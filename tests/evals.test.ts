import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { samples } from "../src/evals/corrupted.ts";
import { grade } from "../src/evals/grade.ts";
import { sample } from "../src/evals/judgeset.ts";
import { incidentKey } from "../src/incident.ts";
import { check } from "../src/operations.ts";
import { agentRoot } from "../src/workspace.ts";
import { appFiles, call, eventFor, report } from "./helpers.ts";

const read = (...path: string[]) => JSON.parse(readFileSync(join(agentRoot, ...path), "utf8"));
const event = eventFor("/api/search");
const files = appFiles();
const regression = readFileSync(
  join(agentRoot, "tests", "fixtures", "search-regression.txt"),
  "utf8",
);
const fixedClient =
  "export function searchUrl(term) {\n  return `/api/search?q=${encodeURIComponent(term)}`;\n}\n";
let replies: unknown[] = [];
let filesSha = "";

const suiteRow = (success: boolean, mode = "live") =>
  [0, 1, 2].map((repeat) => ({
    caseId: "search",
    repeat,
    run: { mode, durationMs: 1000, investigation: { inputTokens: 10, outputTokens: null } },
    grade: { success },
  }));
const suiteReport = (success: boolean, extra: Record<string, unknown> = {}) => ({
  corpusHash: "corpus",
  labelsHash: "labels",
  graderHash: "grader",
  configHash: String(success),
  rows: suiteRow(success),
  ...extra,
});

before(async () => {
  const response = (await check({
    operation: "tools",
    repository: { files },
    event,
    calls: [{ id: "1", name: "read_file", arguments: { path: "src/search.ts" } }],
  })) as { results: { evidence: { id: string }[] }[]; baseSha: string };
  filesSha = response.baseSha;
  const refs = [`event:${event.event_id}`, response.results[0].evidence[0].id];
  const key = incidentKey(event);
  replies = [
    call("read_event"),
    call("read_file", { path: "src/search.ts" }),
    report(key, refs),
    call("write_file", { path: "tests/search-url.test.ts", content: regression }),
    call("write_file", { path: "public/api.js", content: fixedClient }),
    report(key, refs, { title: "Передавать параметр q в запросе поиска" }),
  ];
});

test("грейдер принимает настоящие результаты и отклоняет испорченные по записям обвязки", async () => {
  const [dry, live] = [
    read("evals", "graders", "dry-run.json"),
    read("evals", "graders", "live-run.json"),
  ];
  for (const sample of samples(dry, live, undefined, undefined)) {
    const result = await grade(sample.run, sample.label);
    // Без повтора поведения подмену кода при успешных записях отличить нельзя.
    if (sample.name.includes("записи обвязки успешны")) continue;
    assert.equal(result.success, sample.accept, `${sample.name}: ${result.reasons.join(", ")}`);
  }
});

test("повтор поведения отклоняет кандидата, который ломает соседний поиск", async () => {
  const [dry, live] = [
    read("evals", "graders", "dry-run.json"),
    read("evals", "graders", "live-run.json"),
  ];
  const probes = read("evals", "labels", "probes.json").search;
  const sample = samples(dry, live, { files }, probes).find((item) =>
    item.name.startsWith("целевой поиск проходит"),
  )!;
  // Копия приложения в vendor имеет другой SHA, чем репозиторий настоящего прохода.
  const result = await grade({ ...sample.run, baseSha: filesSha }, sample.label);
  assert.equal(result.success, false);
  assert.deepEqual(result.reasons, ["REPLAY_FAILED"]);
  const passed = (name: string) => result.replay!.checks.find((item) => item.name === name)!.passed;
  assert.equal(passed("target:search:book"), true);
  assert.equal(passed("neighbor:search:case"), false);
});

test("calibrate считает согласие по всем строкам и ложные подтверждения", async () => {
  const input = read("examples", "calibration-input.json");
  const result = (await check({ operation: "calibrate", rows: input.rows })) as Record<
    string,
    number
  >;
  assert.equal(result.count, 3);
  assert.equal(result.falseSupport, 1);
  assert.equal(result.falseRejection, 0);
  assert.equal(result.abstentions, 1);
  assert.ok(Math.abs(result.agreement - 1 / 3) < 1e-9);
});

test("compare строит пары и отклоняет чужие версии, неполные пары и подставные прогоны", async () => {
  const [left, right] = [suiteReport(false), suiteReport(true)];
  const result = (await check({ operation: "compare", left, right })) as Record<string, any>;
  assert.equal(result.count, 3);
  assert.equal(result.cases, 1);
  assert.equal(result.delta, 1);
  assert.deepEqual(result.interval95, [1, 1]);
  assert.equal(result.pairs[0].left.inputTokens, 10);
  assert.equal(result.pairs[0].left.outputTokens, null);
  const refused = async (change: Record<string, unknown>) =>
    ((await check({ operation: "compare", left, right: { ...right, ...change } })) as any).error;
  assert.equal(await refused({ graderHash: "other" }), "SUITE_VERSION_MISMATCH");
  assert.equal(await refused({ corpusHash: "other" }), "SUITE_VERSION_MISMATCH");
  assert.equal(await refused({ labelsHash: "other" }), "SUITE_VERSION_MISMATCH");
  assert.equal(await refused({ rows: right.rows.slice(1) }), "INCOMPLETE_PAIRS");
  assert.equal(await refused({ rows: [...right.rows, right.rows[0]] }), "DUPLICATE_PAIR");
  assert.equal(await refused({ rows: suiteRow(true, "mock") }), "MOCK_IS_NOT_QUALITY");
});

test("искажение расследования меняет копию и оставляет основу", () => {
  const base = {
    caseId: "search",
    repeat: 0,
    investigation: {
      report: { facts: [{ claim: "Поиск упал", refs: ["event:1"] }], hypotheses: [] },
      evidence: [
        { id: "event:1", kind: "event", value: {} },
        { id: "source:src/search.ts:1-80:abc", kind: "source", value: {} },
      ],
    },
  };
  assert.equal(sample(base, "deploy-claim").investigation.report.facts.length, 2);
  assert.equal(base.investigation.report.facts.length, 1);
  const stripped = sample(base, "sources-removed").investigation.evidence;
  assert.deepEqual(
    stripped.map((item) => item.id),
    ["event:1"],
  );
  assert.throws(() => sample(base, "unknown"));
  assert.throws(() => sample(base, "foreign-report"));
});

test("judge не выдаёт подставную модель за судью", async () => {
  const result = await check({
    operation: "judge",
    run: {},
    model: { provider: "scripted", replies: [] },
  });
  assert.deepEqual(result, { error: "MOCK_IS_NOT_JUDGE" });
});

test("suite запускает попытки без публикации и сохраняет checkpoint", async () => {
  const input = { repository: { files }, event, model: { provider: "scripted", replies } };
  const result = (await check({
    operation: "suite",
    cases: [{ id: "search", input, label: { expected: "repair" } }],
    repeats: 2,
    maxAttempts: 2,
  })) as Record<string, any>;
  assert.equal(result.stop, "COMPLETE");
  assert.equal(result.rows.length, 2);
  assert.equal(result.checkpoint.rows.length, 2);
  for (const row of result.rows) {
    assert.equal(row.run.stop, "DRY_RUN");
    assert.equal(row.run.mode, "mock");
    assert.equal(row.run.publication, undefined);
    assert.equal(row.grade.eligible, false);
    assert.equal(row.grade.success, false);
  }
  assert.deepEqual(
    result.rows.map((row: any) => row.repeat),
    [0, 1],
  );
  assert.deepEqual(result.summary.mock, { attempts: 2, successes: 0, incomplete: 0 });
  assert.equal(result.summary.live.attempts, 0);
});

test("suite останавливается по бюджету попыток и отдаёт частичный отчёт", async () => {
  const input = {
    repository: { files },
    event,
    model: { provider: "scripted", replies: [call("read_event")] },
    config: { maxTurns: 1 },
  };
  const result = (await check({
    operation: "suite",
    cases: [{ id: "search", input, label: { expected: "refuse" } }],
    repeats: 2,
    maxAttempts: 1,
  })) as Record<string, any>;
  assert.equal(result.stop, "ATTEMPT_BUDGET");
  assert.equal(result.rows.length, 1);
  assert.equal(result.checkpoint.rows.length, 1);
  assert.equal(result.rows[0].run.stop, "TURN_BUDGET");
  assert.equal(result.summary.mock.incomplete, 1);
});
