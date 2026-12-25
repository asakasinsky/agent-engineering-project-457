import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  formatChanged,
  prepareApp,
  regressionOnBase,
  runChecks,
  runTarget,
  verifyApp,
} from "./app.ts";
import type { Checks, Regression, Verification } from "./app.ts";
import { CheckError, hash, isRecord, resolveConfig, type Config } from "./config.ts";
import { Github, targetError, type GithubConfig, type Publication } from "./github.ts";
import { describeEvent, incidentKey, isEvent, ROUTES, type SdkEvent } from "./incident.ts";
import { createModel } from "./model.ts";
import { validateReport, type Report } from "./report.ts";
import { runStage, type RunMeter, type StageResult } from "./stage.ts";
import { loadState, sameIdentity, saveState, type Identity } from "./state.ts";
import {
  commitTitle,
  investigationPrompt,
  issueBody,
  keyMarker,
  pullBody,
  repairPrompt,
  SYSTEM,
} from "./texts.ts";
import { ALL_TOOLS, READ_TOOLS, toolsHash, type Evidence } from "./tools.ts";
import { changedFiles, changedPaths, deniedChanges } from "./workspace.ts";
import { createWorkspace, disposeWorkspace, git } from "./workspace.ts";
import type { Repository, Workspace } from "./workspace.ts";

export type RunResult = {
  mode: "mock" | "live";
  model: string;
  incidentKey: string;
  baseSha?: string;
  localCommitSha?: string;
  stop: string;
  detail?: string;
  investigation?: StageResult;
  repair?: StageResult;
  baseline?: Verification;
  baselineChecks?: Checks;
  regression?: Regression;
  checks?: Checks;
  verification?: Verification;
  changedFiles?: Record<string, string>;
  patch?: string;
  treeSha?: string;
  commitSha?: string;
  publication?: Publication;
  durationMs: number;
  configHash: string;
  inputHash: string;
  toolsHash: string;
};

type Stop = { stop: string; detail?: string };

const CI_STOPS = { success: "PR_OPENED", failure: "CI_FAILED", pending: "CI_PENDING" } as const;

export async function investigate(input: Record<string, unknown>) {
  if (!isEvent(input.event)) throw new CheckError("EVENT_REQUIRED");
  const event = input.event;
  const config = resolveConfig(input.config);
  const { model, mode, id } = await createModel(input.model);
  const workspace = await createWorkspace(input.repository as Repository);
  try {
    const stage = await investigationStage(workspace, event, config, model, { modelCalls: 0 });
    return {
      ...stage,
      mode,
      model: id,
      incidentKey: incidentKey(event),
      baseSha: workspace.baseSha,
    };
  } finally {
    await disposeWorkspace(workspace);
  }
}

function investigationStage(
  workspace: Workspace,
  event: SdkEvent,
  config: Config,
  model: Parameters<typeof runStage>[0]["model"],
  meter: RunMeter,
) {
  const key = incidentKey(event);
  return runStage({
    name: "investigation",
    model,
    meter,
    config,
    tools: READ_TOOLS,
    context: { workspace, event, config },
    instructions: config.system ?? SYSTEM,
    prompt: investigationPrompt(key, event, workspace.baseSha),
    known: [],
    validate: (report, evidence) =>
      validateReport(report, evidence, {
        incidentKey: key,
        eventId: event.event_id,
        requireSource: true,
      }),
  });
}

export async function publishIssue(input: Record<string, unknown>) {
  if (targetError(input.github)) throw new CheckError("GITHUB_TARGET_DENIED");
  const evidence = (Array.isArray(input.evidence) ? input.evidence : []).filter(
    (item): item is Evidence => isRecord(item) && typeof item.id === "string",
  );
  const key = typeof input.incidentKey === "string" ? input.incidentKey : undefined;
  const invalid = validateReport(input.report, evidence, { incidentKey: key, requireSource: true });
  if (invalid) throw new CheckError(invalid);
  const report = input.report as Report;
  const github = new Github(input.github as GithubConfig);
  const event = evidence.find((item) => item.kind === "event")?.value as SdkEvent | undefined;
  const body = issueBody({
    key: report.incidentKey,
    event,
    report,
    evidence,
    repository: github.repository,
  });
  const issue = await github.ensureIssue(keyMarker(report.incidentKey), report.title, body);
  return { issueUrl: issue.url, issueNumber: issue.number };
}

export async function runWorkflow(raw: unknown): Promise<RunResult> {
  const started = Date.now();
  const input = isRecord(raw) ? raw : {};
  if (!isEvent(input.event)) throw new CheckError("EVENT_REQUIRED");
  const event = input.event;
  const phase = input.phase ?? "repair";
  if (phase !== "investigate" && phase !== "repair" && phase !== "ci")
    throw new CheckError("UNKNOWN_PHASE");
  const repository = (isRecord(input.repository) ? input.repository : {}) as Repository;
  const config = resolveConfig(input.config);
  const key = incidentKey(event);
  const route = describeEvent(event).route;
  const dryRun = input.dryRun === true;
  const scripted = isRecord(input.model) && input.model.provider === "scripted";
  const result: RunResult = {
    mode: scripted ? "mock" : "live",
    model: isRecord(input.model) && typeof input.model.id === "string" ? input.model.id : "",
    incidentKey: key,
    stop: "",
    durationMs: 0,
    configHash: hash(config),
    inputHash: hash([repository, event, input.model, input.github, phase, dryRun]),
    toolsHash: toolsHash(ALL_TOOLS),
  };

  const githubConfig = isRecord(input.github) ? (input.github as GithubConfig) : undefined;
  const target = githubConfig && !targetError(githubConfig) ? githubConfig.repository : undefined;
  // Логин и токен из адреса в файл состояния не попадают.
  const source = typeof repository.url === "string" ? repository.url : undefined;
  const identity: Identity = {
    repository: target?.toLowerCase() ?? source?.replace(/\/\/[^/@]*@/, "//") ?? "files",
    incidentKey: key,
    release: event.release ?? "",
  };
  const statePath = typeof input.statePath === "string" && input.statePath ? input.statePath : null;
  let publication: Publication | undefined;
  let stage = "started";

  // Пробный запуск файл состояния не создаёт и не меняет.
  const save = async () => {
    if (!statePath || dryRun) return;
    await saveState(statePath, {
      ...identity,
      stage,
      ...(result.stop ? { stop: result.stop } : {}),
      ...(result.baseSha ? { baseSha: result.baseSha } : {}),
      updatedAt: new Date().toISOString(),
      ...(publication ? { publication } : {}),
    });
  };

  const body = async (): Promise<Stop> => {
    if (input.github != null && targetError(input.github)) return { stop: "GITHUB_TARGET_DENIED" };
    const github = githubConfig && !dryRun ? new Github(githubConfig) : null;
    const state = statePath ? await loadState(statePath) : null;
    if (state && !sameIdentity(state, identity)) return { stop: "STATE_INPUT_MISMATCH" };
    publication = state?.publication ? { ...state.publication } : undefined;
    if (publication) result.publication = publication;

    if (phase === "ci") {
      if (!githubConfig || !publication?.commitSha) return { stop: "STATE_PR_REQUIRED" };
      result.commitSha = publication.commitSha;
      result.treeSha = publication.treeSha;
      const ci = await new Github(githubConfig).waitForCi(publication.commitSha);
      Object.assign(publication, { ciStatus: ci.status, ciUrl: ci.url });
      stage = "published";
      return { stop: CI_STOPS[ci.status] };
    }

    if (repository.files && repository.ref && repository.ref !== event.release) {
      return { stop: "SOURCE_REF_MISMATCH" };
    }
    const { model, mode, id } = await createModel(input.model);
    Object.assign(result, { mode, model: id });
    const workspace = await createWorkspace(repository);
    try {
      result.baseSha = workspace.baseSha;
      if (!repository.files && workspace.baseSha !== event.release)
        return { stop: "SOURCE_REF_MISMATCH" };
      const context = { workspace, event, config };
      // Событие без известного маршрута нельзя воспроизвести: по флагу агент расследует его без исправления.
      const routed = ROUTES.includes(route);
      if (phase === "repair" && !routed && !config.investigateUnrouted)
        return { stop: "UNSUPPORTED_ROUTE" };
      if (phase === "repair" && routed) {
        await prepareApp(workspace);
        result.baseline = await verifyApp(context);
        if (result.baseline.targetPassed) return { stop: "ALREADY_FIXED" };
      }

      const meter: RunMeter = { modelCalls: 0 };
      const investigation = await investigationStage(workspace, event, config, model, meter);
      result.investigation = investigation;
      stage = "investigated";
      if (investigation.stop !== "COMPLETE" || !investigation.report)
        return { stop: investigation.stop };
      const cause = investigation.report;
      if (cause.decision === "needs_context") return { stop: "NEEDS_CONTEXT" };
      if (phase === "repair" && !routed) return { stop: "UNSUPPORTED_ROUTE" };

      if (github) {
        const text = issueBody({
          key,
          event,
          report: cause,
          evidence: investigation.evidence,
          repository: github.repository,
        });
        const issue = await github.ensureIssue(keyMarker(key), cause.title, text);
        publication = { ...publication, issueUrl: issue.url, issueNumber: issue.number };
        result.publication = publication;
        stage = "issue_opened";
        await save();
      }
      if (phase === "investigate") return { stop: github ? "ISSUE_OPENED" : "INVESTIGATED" };

      result.baselineChecks = await runTarget(context, "test");
      if (!result.baselineChecks.passed) return { stop: "BASE_CHECKS_FAILED" };

      const repair = await runStage({
        name: "repair",
        model,
        meter,
        config,
        tools: ALL_TOOLS,
        context,
        instructions: config.system ?? SYSTEM,
        prompt: repairPrompt(key, event, cause, investigation.evidence, publication?.issueUrl),
        known: investigation.evidence,
        validate: (report, evidence) =>
          validateReport(report, evidence, {
            incidentKey: key,
            eventId: event.event_id,
            requireSource: false,
          }),
      });
      result.repair = repair;
      await formatChanged(context);
      result.changedFiles = await changedFiles(workspace);
      if (repair.stop !== "COMPLETE" || !repair.report) return { stop: repair.stop };
      if (repair.report.decision === "needs_context") return { stop: "NEEDS_CONTEXT" };
      const paths = Object.keys(result.changedFiles);
      if (!paths.length) return { stop: "NO_CHANGE" };
      if (!paths.some((path) => path.startsWith("tests/")))
        return { stop: "REGRESSION_TEST_REQUIRED" };

      result.regression = await regressionOnBase(context);
      if (!result.regression.failedOnBase) return { stop: "REGRESSION_NOT_REPRODUCED" };
      result.checks = await runChecks(context);
      result.changedFiles = await changedFiles(workspace);
      if (!result.checks.passed) return { stop: "CHECKS_FAILED" };
      // Тест и код кандидата исполнялись в рабочей копии и могли писать мимо write_file.
      const denied = await deniedChanges(workspace);
      if (denied.length) return { stop: "PROTECTED_FILE_CHANGED", detail: denied.join(", ") };

      const title = commitTitle(route, repair.report.title);
      const baseTree = await git(workspace, ["rev-parse", `${workspace.baseSha}^{tree}`]);
      const staged = await changedPaths(workspace);
      // --force берёт и файлы под .gitignore: проверенное дерево совпадает с рабочей копией.
      await git(workspace, ["add", "--all", "--force", "--", ...staged]);
      await git(workspace, ["commit", "--quiet", "-m", title]);
      result.localCommitSha = await git(workspace, ["rev-parse", "HEAD"]);
      result.treeSha = await git(workspace, ["rev-parse", "HEAD^{tree}"]);
      result.patch = `${await git(workspace, ["diff", workspace.baseSha, "HEAD"])}\n`;
      result.verification = await verifyApp(context);
      stage = "verified";
      if (!result.verification.passed) return { stop: "VERIFICATION_FAILED" };
      if (dryRun) return { stop: "DRY_RUN" };
      if (!github || !publication?.issueNumber) return { stop: "VERIFIED_LOCAL" };

      const blob = { mode: "100644" as const, type: "blob" as const };
      const entry = (path: string, content: string) => ({ path, ...blob, content });
      const files = result.changedFiles;
      const removed = staged.filter((path) => !(path in files));
      const branch = `incident/${key}`;
      const commitSha = await github.publishTree({
        branch,
        baseSha: workspace.baseSha,
        baseTree,
        treeSha: result.treeSha,
        changed: [
          ...Object.keys(files).map((path) => entry(path, files[path])),
          ...removed.map((path) => ({ path, ...blob, sha: null })),
        ],
        all: async () => {
          const listed = await git(workspace, ["ls-tree", "-r", "-z", "--name-only", "HEAD"]);
          const tracked = listed.split("\0");
          return Promise.all(
            tracked
              .filter(Boolean)
              .map(async (path) => entry(path, await readFile(join(workspace.dir, path), "utf8"))),
          );
        },
        message: `${title}\n\nCloses #${publication.issueNumber}`,
      });
      const text = pullBody({
        issueNumber: publication.issueNumber,
        key,
        baseSha: workspace.baseSha,
        treeSha: result.treeSha,
        localCommitSha: result.localCommitSha,
        investigation: cause,
        repair: repair.report,
        changed: staged,
        regression: result.regression,
        checks: result.checks,
        verification: result.verification,
        evidence: [...investigation.evidence, ...repair.evidence],
        repository: github.repository,
      });
      const pull = await github.ensurePull(branch, title, text);
      result.commitSha = commitSha;
      Object.assign(publication, {
        prUrl: pull.url,
        prNumber: pull.number,
        branch,
        commitSha,
        treeSha: result.treeSha,
        ciStatus: "pending",
      });
      stage = "published";
      await save();
      const ci = await github.waitForCi(commitSha);
      Object.assign(publication, { ciStatus: ci.status, ciUrl: ci.url });
      return { stop: CI_STOPS[ci.status] };
    } finally {
      await disposeWorkspace(workspace);
    }
  };

  try {
    Object.assign(result, await body());
  } catch (error) {
    // Сбой не стирает уже полученные части результата: причина уходит в stop и detail.
    const known = error instanceof CheckError;
    const detail = known ? error.detail : String((error as Error)?.message ?? error).slice(0, 1000);
    Object.assign(result, {
      stop: known ? error.code : "INTERNAL_ERROR",
      ...(detail ? { detail } : {}),
    });
  }
  const untouched = ["STATE_INPUT_MISMATCH", "GITHUB_TARGET_DENIED", "STATE_PR_REQUIRED"];
  if (!untouched.includes(result.stop)) await save().catch(() => {});
  result.durationMs = Date.now() - started;
  return result;
}
