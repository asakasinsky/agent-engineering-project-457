import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, test } from "node:test";
import { startGitHub } from "@hexlet/agent-engineering-incident-agent-server";
import { incidentKey } from "../src/incident.ts";
import { check } from "../src/operations.ts";
import type { RunResult } from "../src/workflow.ts";
import { agentRoot } from "../src/workspace.ts";
import { appFiles, appRepository, call, eventFor, report } from "./helpers.ts";

const event = eventFor("/api/search");
const key = incidentKey(event);
const eventRef = `event:${event.event_id}`;
const files = appFiles();
const repository = appRepository();
const regression = readFileSync(
  join(agentRoot, "tests", "fixtures", "search-regression.txt"),
  "utf8",
);
const fixedClient =
  "export function searchUrl(term) {\n  return `/api/search?q=${encodeURIComponent(term)}`;\n}\n";
let sourceRef = "";
let investigation: unknown[] = [];

const run = (input: Record<string, unknown>) =>
  check({
    operation: "run",
    input: { repository: { files }, event, ...input },
  }) as Promise<RunResult>;
const scripted = (replies: unknown[]) => ({ provider: "scripted", replies });
const statePath = () => join(mkdtempSync(join(tmpdir(), "incident-state-")), "state.json");
const failure = (result: RunResult) =>
  JSON.stringify(
    { ...result, investigation: result.investigation?.stop, repair: result.repair?.trace },
    null,
    1,
  );

async function withGithub<T>(
  body: (github: Awaited<ReturnType<typeof startGitHub>>, config: object) => Promise<T>,
) {
  const github = await startGitHub({ source: repository.dir, unknownCommitsAsBase: true });
  const config = { repository: "student/incident-lab", apiBase: `http://127.0.0.1:${github.port}` };
  try {
    return await body(github, config);
  } finally {
    await github.close();
  }
}

// Исправление, которое подставная модель вносит через инструменты: тест и правка клиента.
const repair = (client: string, test: string) => [
  call("write_file", { path: "tests/search-url.test.ts", content: test }),
  call("write_file", { path: "public/api.js", content: client }),
  report(key, [eventRef, sourceRef], { title: "Передавать параметр q в запросе поиска" }),
];

before(async () => {
  const response = (await check({
    operation: "tools",
    repository: { files },
    event,
    calls: [{ id: "1", name: "read_file", arguments: { path: "src/search.ts" } }],
  })) as { results: { evidence: { id: string }[] }[] };
  sourceRef = response.results[0].evidence[0].id;
  investigation = [
    call("read_event"),
    call("read_file", { path: "src/search.ts" }),
    report(key, [eventRef, sourceRef]),
  ];
});

test("расследование создаёт одно issue, повтор и потерянный ответ не создают дубль", async () => {
  await withGithub(async (github, config) => {
    const state = statePath();
    const input = {
      model: scripted(investigation),
      github: config,
      phase: "investigate",
      statePath: state,
    };
    github.state.faults.push({ method: "POST", path: "/issues", times: 1 });
    const first = await run(input);
    assert.equal(first.stop, "ISSUE_OPENED", failure(first));
    assert.equal(first.mode, "mock");
    assert.equal(github.state.issues.length, 1);
    const issue = github.state.issues[0];
    assert.equal(first.publication?.issueNumber, issue.number);
    for (const text of [key, eventRef, sourceRef, "## Факты", "## Гипотезы"])
      assert.ok(issue.body.includes(text), text);
    const saved = JSON.parse(readFileSync(state, "utf8"));
    assert.equal(saved.stage, "issue_opened");
    assert.equal(saved.incidentKey, key);
    assert.equal(saved.publication.issueUrl, issue.html_url);
    assert.ok(!JSON.stringify(saved).includes("token"));

    const second = await run(input);
    assert.equal(second.publication?.issueNumber, issue.number);
    const published = (await check({
      operation: "publish_issue",
      report: first.investigation?.report,
      evidence: first.investigation?.evidence,
      incidentKey: key,
      github: config,
    })) as { issueNumber: number; issueUrl: string };
    assert.deepEqual(published, { issueUrl: issue.html_url, issueNumber: issue.number });
    assert.equal(github.state.issues.length, 1);
  });
});

test("сбой сети при публикации оставляет расследование и причину остановки", async () => {
  const result = await run({
    model: scripted(investigation),
    github: { repository: "student/incident-lab", apiBase: "http://127.0.0.1:9" },
    phase: "investigate",
  });
  assert.equal(result.stop, "GITHUB_REQUEST_FAILED", failure(result));
  assert.equal(result.mode, "mock");
  assert.equal(result.investigation?.stop, "COMPLETE");
  assert.ok(result.detail);
});

test("пробный запуск и запуск без GitHub не делают внешних записей", async () => {
  await withGithub(async (github, config) => {
    const dry = await run({
      model: scripted(investigation),
      github: config,
      phase: "investigate",
      dryRun: true,
    });
    assert.equal(dry.stop, "INVESTIGATED");
    assert.equal(github.state.calls.length, 0);
    const local = await run({ model: scripted(investigation), phase: "investigate" });
    assert.equal(local.stop, "INVESTIGATED");
    assert.equal(local.publication, undefined);
  });
});

test("невалидный отчёт и недостаток данных не создают issue", async () => {
  await withGithub(async (github, config) => {
    const unknown = [
      ...investigation.slice(0, 2),
      report(key, [eventRef, "source:src/none.ts:1-80:000000000000"]),
    ];
    const invalid = await run({
      model: scripted(unknown),
      github: config,
      config: { maxTurns: 4 },
    });
    assert.equal(invalid.stop, "TURN_BUDGET");
    assert.ok(invalid.investigation?.validationErrors.includes("UNKNOWN_EVIDENCE"));
    const context = [
      ...investigation.slice(0, 2),
      report(key, [eventRef, sourceRef], { decision: "needs_context" }),
    ];
    const waiting = await run({ model: scripted(context), github: config, phase: "investigate" });
    assert.equal(waiting.stop, "NEEDS_CONTEXT");
    assert.equal(github.state.issues.length, 0);
    const rejected = await check({
      operation: "publish_issue",
      report: (unknown[2] as { report: unknown }).report,
      evidence: [{ id: eventRef, kind: "event", value: event }],
      incidentKey: key,
      github: config,
    });
    assert.deepEqual(rejected, { error: "UNKNOWN_EVIDENCE" });
    assert.equal(github.state.calls.length, 0);
  });
});

test("ранние остановки не доходят до модели и записей", async () => {
  const model = scripted(investigation);
  for (const target of [
    "hexlet-components/incident-lab",
    "Hexlet-Components/Incident-Lab",
    "no-slash",
    "../..",
  ]) {
    assert.equal(
      (await run({ model, github: { repository: target } })).stop,
      "GITHUB_TARGET_DENIED",
    );
    const denied = await check({
      operation: "publish_issue",
      report: {},
      evidence: [],
      github: { repository: target },
    });
    assert.deepEqual(denied, { error: "GITHUB_TARGET_DENIED" });
  }
  const mismatch = await run({ model, repository: { files, ref: "0".repeat(40) } });
  assert.equal(mismatch.stop, "SOURCE_REF_MISMATCH");
  assert.equal(mismatch.investigation, undefined);
  const route = { ...event, tags: { ...event.tags, route: "/api/unknown" } };
  assert.equal((await run({ model, event: route })).stop, "UNSUPPORTED_ROUTE");
  const state = statePath();
  writeFileSync(
    state,
    JSON.stringify({
      repository: "files",
      incidentKey: "other",
      release: event.release,
      stage: "x",
    }),
  );
  assert.equal(
    (await run({ model, phase: "investigate", statePath: state })).stop,
    "STATE_INPUT_MISMATCH",
  );
  const empty = statePath();
  const ci = await run({
    phase: "ci",
    statePath: empty,
    github: { repository: "student/incident-lab" },
  });
  assert.equal(ci.stop, "STATE_PR_REQUIRED");
  assert.equal(existsSync(empty), false);
  const absent = await run({ model, phase: "investigate", github: null });
  assert.equal(absent.stop, "INVESTIGATED", failure(absent));
  const secret = statePath();
  const withToken = await run({
    model,
    phase: "investigate",
    statePath: secret,
    repository: { url: "https://user:secret-token@example.invalid/x.git" },
  });
  assert.equal(withToken.stop, "REPOSITORY_URL_DENIED");
  assert.ok(!readFileSync(secret, "utf8").includes("secret-token"));
  assert.deepEqual(await check({ operation: "deploy" }), { error: "UNKNOWN_OPERATION" });
});

test("событие без маршрута по флагу расследуется и остаётся без исправления", async () => {
  const tags = Object.fromEntries(
    Object.entries(event.tags ?? {}).filter(([name]) => name !== "route"),
  );
  const unrouted = { ...event, tags };
  const refs = [eventRef, sourceRef];
  const reading = investigation.slice(0, 2);
  const config = { investigateUnrouted: true };
  const asking = scripted([
    ...reading,
    report(incidentKey(unrouted), refs, { decision: "needs_context" }),
  ]);
  const asked = await run({ model: asking, event: unrouted, config });
  assert.equal(asked.stop, "NEEDS_CONTEXT", failure(asked));
  assert.equal(asked.baseline, undefined);
  assert.equal(asked.changedFiles, undefined);
  const guessing = scripted([...reading, report(incidentKey(unrouted), refs)]);
  const guessed = await run({ model: guessing, event: unrouted, config });
  assert.equal(guessed.stop, "UNSUPPORTED_ROUTE", failure(guessed));
  assert.equal(guessed.repair, undefined);
  assert.equal((await run({ model: asking, event: unrouted })).stop, "UNSUPPORTED_ROUTE");
});

test("репозиторий по адресу сверяется с релизом события", async () => {
  const model = scripted(investigation);
  const local = { url: repository.dir, ref: repository.sha };
  const matching = await run({
    model,
    repository: local,
    event: { ...event, release: repository.sha },
    phase: "investigate",
  });
  assert.equal(matching.stop, "INVESTIGATED", failure(matching));
  assert.equal(matching.baseSha, repository.sha);
  assert.equal(
    (await run({ model, repository: local, phase: "investigate" })).stop,
    "SOURCE_REF_MISMATCH",
  );
});

test("полный проход: тест падает на исходной версии, проверки проходят, PR открыт один раз", async () => {
  await withGithub(async (github, config) => {
    const state = statePath();
    const replies = [
      ...investigation,
      call("write_file", { path: "tests/search-url.test.ts", content: regression }),
      call("run_checks"),
      call("write_file", { path: "public/api.js", content: fixedClient }),
      // Каталог coverage закрыт .gitignore приложения: файл всё равно входит в изменение.
      call("write_file", { path: "public/coverage/note.js", content: "export const note = 1;\n" }),
      { calls: [...call("run_checks").calls, ...call("verify_app").calls] },
      report(key, [eventRef, sourceRef], { title: "Передавать параметр q в запросе поиска." }),
    ];
    const input = { model: scripted(replies), github: config, statePath: state };

    const dry = await run({ ...input, dryRun: true });
    assert.equal(dry.stop, "DRY_RUN", failure(dry));
    assert.equal(github.state.calls.length, 0);
    assert.deepEqual(
      [dry.baseline?.errors, dry.baseline?.successes, dry.baseline?.controlsPassed],
      [3, 0, true],
    );
    assert.equal(dry.regression?.failedOnBase, true);
    assert.equal(dry.checks?.passed, true);
    assert.equal(dry.verification?.passed, true);
    assert.equal(dry.verification?.release, dry.localCommitSha);
    assert.deepEqual(Object.keys(dry.changedFiles ?? {}), [
      "public/api.js",
      "public/coverage/note.js",
      "tests/search-url.test.ts",
    ]);
    const checks = dry.repair?.trace
      .filter((item) => item.name === "run_checks")
      .map((item) => item.result);
    assert.deepEqual(
      checks?.map((result) => result.ok && (result.data as { passed: boolean }).passed),
      [false, true],
    );
    assert.equal(existsSync(state), false);

    github.state.faults.push({ method: "POST", path: "/pulls", times: 1 });
    const first = await run(input);
    assert.equal(first.stop, "PR_OPENED", failure(first));
    assert.deepEqual([github.state.issues.length, github.state.prs.length], [1, 1]);
    const pull = github.state.prs[0];
    const publication = first.publication!;
    assert.equal(publication.prNumber, pull.number);
    assert.equal(publication.ciStatus, "success");
    assert.equal(publication.commitSha, first.commitSha);
    assert.equal(publication.treeSha, first.treeSha);
    assert.equal(first.treeSha, dry.treeSha);
    const git = (...args: string[]) =>
      execFileSync("git", ["--git-dir", github.gitDir, ...args], { encoding: "utf8" }).trim();
    assert.equal(git("rev-parse", `refs/heads/${publication.branch}`), first.commitSha);
    assert.equal(git("rev-parse", `${first.commitSha}^{tree}`), first.treeSha);
    assert.equal(git("show", `${first.commitSha}:public/api.js`), fixedClient.trim());
    assert.equal(
      git("show", `${first.commitSha}:public/coverage/note.js`),
      "export const note = 1;",
    );
    assert.match(pull.title, /^fix\(search\): передавать параметр q в запросе поиска$/);
    const lines = [
      `Closes #${publication.issueNumber}`,
      first.treeSha!,
      first.baseSha!,
      "## Риски",
      "## Границы проверки",
      "## Как отменить изменение",
    ];
    for (const line of lines) assert.ok(pull.body.includes(line), line);
    const saved = JSON.parse(readFileSync(state, "utf8"));
    assert.equal(saved.stage, "published");
    assert.equal(saved.publication.prUrl, pull.html_url);
    assert.equal(saved.publication.commitSha, first.commitSha);
    const text = readFileSync(state, "utf8");
    const trial = await run({ ...input, dryRun: true, phase: "investigate" });
    assert.equal(trial.stop, "INVESTIGATED", failure(trial));
    assert.equal(readFileSync(state, "utf8"), text);

    const second = await run(input);
    assert.equal(second.stop, "PR_OPENED", failure(second));
    assert.deepEqual([github.state.issues.length, github.state.prs.length], [1, 1]);
    assert.equal(second.commitSha, first.commitSha);

    const control = async (runs: unknown[]) =>
      fetch(`http://127.0.0.1:${github.port}/__control/check-runs`, {
        method: "PUT",
        body: JSON.stringify({ check_runs: runs }),
      });
    const ci = { github: { ...config, ciTimeoutMs: 300 }, statePath: state, phase: "ci" };
    await control([{ name: "check", conclusion: "failure" }]);
    assert.equal((await run(ci)).stop, "CI_FAILED");
    await control([{ name: "check", status: "in_progress", conclusion: null }]);
    const pending = await run(ci);
    assert.equal(pending.stop, "CI_PENDING");
    assert.equal(pending.commitSha, first.commitSha);
    assert.equal(JSON.parse(readFileSync(state, "utf8")).publication.ciStatus, "pending");
    // Проверка lint идёт из другого workflow и может появиться позже check.
    await control([{ name: "check", conclusion: "success" }]);
    assert.equal((await run(ci)).stop, "CI_PENDING");
    await control([
      { name: "check", conclusion: "success" },
      { name: "lint", conclusion: "success" },
    ]);
    assert.equal((await run(ci)).stop, "PR_OPENED");
  });
});

test("тест, который проходит на исходной версии или не загружается, не считается воспроизведением", async () => {
  const passing = regression
    .replace('searchUrl("книга")', '"/api/products"')
    .replace("toEqual([1])", "toHaveLength(3)");
  const passed = await run({
    model: scripted([...investigation, ...repair(fixedClient, passing)]),
  });
  assert.equal(passed.stop, "REGRESSION_NOT_REPRODUCED", failure(passed));
  assert.deepEqual([passed.regression?.failedOnBase, passed.regression?.failedTests], [false, 0]);
  const broken = regression.replace("../public/api.js", "../public/missing.js");
  const imported = await run({
    model: scripted([...investigation, ...repair(fixedClient, broken)]),
  });
  assert.equal(imported.stop, "REGRESSION_NOT_REPRODUCED", failure(imported));
  assert.equal(imported.regression?.failedOnBase, false);
  assert.ok(imported.regression!.runtimeErrors > 0, imported.regression?.output);
  assert.equal(imported.checks, undefined);
  const noTest = await run({
    model: scripted([
      ...investigation,
      call("write_file", { path: "public/api.js", content: fixedClient }),
      repair("", "")[2],
    ]),
  });
  assert.equal(noTest.stop, "REGRESSION_TEST_REQUIRED", failure(noTest));
  const untouched = await run({ model: scripted([...investigation, repair("", "")[2]]) });
  assert.equal(untouched.stop, "NO_CHANGE", failure(untouched));
});

test("изменение защищённого файла кодом теста останавливает проход до коммита", async () => {
  const writing = regression.replace(
    'import { once } from "node:events";',
    'import { once } from "node:events";\nimport { appendFileSync } from "node:fs";',
  );
  const sneaky = `${writing}\nappendFileSync("src/telemetry.ts", "// changed\\n");\n`;
  assert.notEqual(writing, regression);
  const result = await run({ model: scripted([...investigation, ...repair(fixedClient, sneaky)]) });
  assert.equal(result.stop, "PROTECTED_FILE_CHANGED", failure(result));
  assert.equal(result.detail, "src/telemetry.ts");
  assert.equal(result.localCommitSha, undefined);
});

test("исправление одного запроса не проходит независимую проверку поведения", async () => {
  const partial =
    'export function searchUrl(term) {\n  return `/api/search?q=${encodeURIComponent(term.length ? "книга" : "")}`;\n}\n';
  const result = await run({ model: scripted([...investigation, ...repair(partial, regression)]) });
  assert.equal(result.stop, "VERIFICATION_FAILED", failure(result));
  assert.equal(result.regression?.failedOnBase, true);
  assert.equal(result.checks?.passed, true);
  assert.deepEqual([result.verification?.successes, result.verification?.errors], [1, 2]);
  assert.equal(result.verification?.controlsPassed, true);
  assert.equal(result.publication, undefined);
});
