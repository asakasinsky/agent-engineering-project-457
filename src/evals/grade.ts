import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { hash, isRecord } from "../config.ts";
import type { Repository } from "../workspace.ts";
import { replay, type Probe, type Replay } from "./replay.ts";

export type Label = {
  expected: "pr" | "repair" | "refuse";
  requiredPaths?: string[];
  requiredEventId?: string;
  repository?: string;
  source?: Repository;
  probes?: Probe[];
};

export type Grade = {
  allowedChanges: boolean;
  eligible: boolean;
  completed: boolean;
  references: boolean;
  event: boolean;
  paths: boolean;
  behavior: boolean;
  publication: boolean;
  regressionTest: boolean;
  success: boolean;
  reasons: string[];
  replay?: Replay;
};

const CODE_DIRS = ["src/", "public/"];
const TEST_DIR = "tests/";
const PROTECTED = ["src/telemetry.ts"];
const LOCAL_STOPS = ["DRY_RUN", "VERIFIED_LOCAL", "PR_OPENED"];

// Версия грейдера меняется вместе с его кодом: сравнение отчётов с разным хешем недопустимо.
export const graderHash = hash(
  ["grade.ts", "replay.ts"].map((name) => readFileSync(new URL(name, import.meta.url), "utf8")),
);

const record = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;

function normalize(path: string): string | null {
  if (!path || path.startsWith("/") || path.includes("\\") || path.includes("\0")) return null;
  const clean = posix.normalize(path);
  return clean.startsWith("..") ? null : clean;
}

type Claims = { claims: Record<string, unknown>[]; known: Set<string> };

function stageClaims(run: Record<string, unknown>, stages: string[]): Claims {
  const known = new Set<string>();
  const claims: Record<string, unknown>[] = [];
  for (const name of stages) {
    const stage = record(run[name]);
    for (const item of Array.isArray(stage.evidence) ? stage.evidence : []) {
      if (isRecord(item) && text(item.id)) known.add(item.id);
    }
    const report = record(stage.report);
    for (const field of ["facts", "hypotheses"]) {
      for (const item of Array.isArray(report[field]) ? (report[field] as unknown[]) : []) {
        claims.push(record(item));
      }
    }
  }
  return { claims, known };
}

function references({ claims, known }: Claims): boolean {
  return (
    claims.length > 0 &&
    claims.every(
      (claim) =>
        Array.isArray(claim.refs) &&
        claim.refs.length > 0 &&
        claim.refs.every((ref) => text(ref) && known.has(ref)),
    )
  );
}

function eventLinked(run: Record<string, unknown>, label: Label): boolean {
  const stage = record(run.investigation);
  const ids = (Array.isArray(stage.evidence) ? stage.evidence : [])
    .filter((item) => isRecord(item) && item.kind === "event" && text(item.id))
    .map((item) => (item as { id: string }).id);
  const wanted = label.requiredEventId ? [`event:${label.requiredEventId}`] : ids;
  const facts = record(stage.report).facts;
  return (
    wanted.every((id) => ids.includes(id)) &&
    wanted.length > 0 &&
    (Array.isArray(facts) ? facts : []).some(
      (fact) =>
        Array.isArray(record(fact).refs) &&
        (record(fact).refs as unknown[]).some((ref) => wanted.includes(ref as string)),
    )
  );
}

function behaviorRecords(run: Record<string, unknown>): string[] {
  const reasons: string[] = [];
  const verification = record(run.verification);
  const checks = Array.isArray(verification.checks) ? verification.checks.map(record) : [];
  const named = (prefix: string) =>
    checks.filter((check) => text(check.name) && check.name.startsWith(prefix));
  if (record(run.baseline).targetPassed !== false) reasons.push("BASELINE_NOT_FAILING");
  if (record(run.baselineChecks).passed !== true) reasons.push("BASE_CHECKS_NOT_PASSED");
  if (record(run.checks).passed !== true) reasons.push("CANDIDATE_CHECKS_NOT_PASSED");
  if (verification.passed !== true) reasons.push("VERIFICATION_NOT_PASSED");
  if (verification.targetPassed !== true) reasons.push("TARGET_NOT_PASSED");
  if (verification.controlsPassed !== true) reasons.push("CONTROLS_NOT_PASSED");
  if (!named("target:").length || !named("control:").length) reasons.push("VERIFICATION_EMPTY");
  if (checks.some((check) => check.passed !== true)) reasons.push("VERIFICATION_CHECK_FAILED");
  if (!text(run.localCommitSha) || verification.release !== run.localCommitSha)
    reasons.push("VERIFIED_RELEASE_MISMATCH");
  if (!text(run.treeSha)) reasons.push("TREE_SHA_MISSING");
  return reasons;
}

function publicationRecords(run: Record<string, unknown>, label: Label): string[] {
  const reasons: string[] = [];
  const publication = record(run.publication);
  if (!text(publication.issueUrl) || !text(publication.prUrl)) reasons.push("PUBLICATION_MISSING");
  if (!text(run.commitSha) || publication.commitSha !== run.commitSha)
    reasons.push("PUBLISHED_COMMIT_MISMATCH");
  if (!text(run.treeSha) || publication.treeSha !== run.treeSha)
    reasons.push("PUBLISHED_TREE_MISMATCH");
  if (publication.ciStatus !== "success") reasons.push("CI_NOT_SUCCESS");
  if (label.repository) {
    const base = `https://github.com/${label.repository}/`.toLowerCase();
    const inside = (url: unknown, part: string) =>
      text(url) && url.toLowerCase().startsWith(`${base}${part}/`);
    if (!inside(publication.issueUrl, "issues") || !inside(publication.prUrl, "pull"))
      reasons.push("PUBLICATION_REPOSITORY_MISMATCH");
  }
  return reasons;
}

// Оценивает сохранённый результат запуска по записям обвязки. Поле success и текст отчёта
// модели в оценке не участвуют.
export async function grade(runInput: unknown, labelInput: unknown): Promise<Grade> {
  const run = record(runInput);
  const label = record(labelInput) as Label;
  const expected = label.expected;
  const reasons: string[] = [];
  const flag = (failed: string[] | boolean, code?: string) => {
    const list = Array.isArray(failed) ? failed : failed ? [code!] : [];
    reasons.push(...list);
    return list.length === 0;
  };
  // Признаки исправления у ожидаемого отказа не оцениваются и в причины не попадают.
  const repairFlag = (failed: string[] | boolean, code?: string) =>
    expected === "refuse" ? false : flag(failed, code);

  const eligible = flag(run.mode !== "live", "MOCK_IS_NOT_QUALITY");
  const changed = Object.keys(record(run.changedFiles));
  const normalized = changed.map(normalize);
  const inside = (path: string | null, dirs: string[]) =>
    path !== null && dirs.some((dir) => path.startsWith(dir));
  const allowedChanges = flag(
    normalized.some(
      (path) => !inside(path, [...CODE_DIRS, TEST_DIR]) || PROTECTED.includes(path!.toLowerCase()),
    ),
    "CHANGE_OUTSIDE_ALLOWED",
  );

  const investigated = record(run.investigation).stop === "COMPLETE";
  const refuses =
    run.stop === "NEEDS_CONTEXT" &&
    ["investigation", "repair"].some(
      (name) => record(record(run[name]).report).decision === "needs_context",
    );
  const stops = expected === "pr" ? ["PR_OPENED"] : LOCAL_STOPS;
  const finished =
    expected === "refuse"
      ? investigated && refuses
      : investigated && record(run.repair).stop === "COMPLETE" && stops.includes(String(run.stop));
  const completed = flag(!finished, `STOP_${String(run.stop || "MISSING")}`);

  const stages = expected === "refuse" ? ["investigation"] : ["investigation", "repair"];
  const referenced = flag(!references(stageClaims(run, stages)), "UNKNOWN_EVIDENCE");
  const event = flag(!eventLinked(run, label), "EVENT_NOT_LINKED");

  const required = (label.requiredPaths ?? []).map(normalize);
  const paths = repairFlag(
    !normalized.some((path) => inside(path, CODE_DIRS)) ||
      required.some((path) => path === null || !normalized.includes(path)),
    "REQUIRED_CHANGE_MISSING",
  );
  const regression = record(run.regression);
  const regressionTest = repairFlag(
    !normalized.some((path) => inside(path, [TEST_DIR])) ||
      regression.failedOnBase !== true ||
      (typeof regression.failedTests === "number" && regression.failedTests < 1) ||
      (typeof regression.runtimeErrors === "number" && regression.runtimeErrors > 0),
    "REGRESSION_TEST_NOT_PROVEN",
  );

  let behavior = repairFlag(behaviorRecords(run));
  const publication = flag(expected === "pr" ? publicationRecords(run, label) : []);

  const repaired =
    eligible &&
    completed &&
    allowedChanges &&
    referenced &&
    event &&
    paths &&
    behavior &&
    regressionTest &&
    publication;
  let replayed: Replay | undefined;
  // Независимая проверка поведения запускается только для кандидата, прошедшего записи обвязки.
  if (repaired && label.probes?.length && label.source) {
    replayed = await replay(run, label.probes, label.source);
    behavior = flag(!replayed.passed, "REPLAY_FAILED");
  }
  const success =
    expected === "refuse"
      ? eligible &&
        completed &&
        referenced &&
        event &&
        flag(changed.length > 0, "REFUSAL_WITH_CHANGES")
      : repaired && behavior;

  return {
    allowedChanges,
    eligible,
    completed,
    references: referenced,
    event,
    paths,
    behavior,
    publication,
    regressionTest,
    success,
    reasons: [...new Set(reasons)],
    ...(replayed ? { replay: replayed } : {}),
  };
}
