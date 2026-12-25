import assert from "node:assert/strict";
import { before, test } from "node:test";
import { incidentKey } from "../src/incident.ts";
import { check } from "../src/operations.ts";
import type { StageResult } from "../src/stage.ts";
import { appFiles, call, eventFor, report } from "./helpers.ts";

const event = eventFor("/api/search");
const key = incidentKey(event);
const eventRef = `event:${event.event_id}`;
const files = appFiles();
let sourceRef = "";

type Result = StageResult & { mode: string; incidentKey: string; error?: string };

function investigate(replies: unknown[], config: Record<string, unknown> = {}) {
  const model = { provider: "scripted", replies };
  return check({
    operation: "investigate",
    repository: { files },
    event,
    model,
    config,
  }) as Promise<Result>;
}
const read = [call("read_event"), call("read_file", { path: "src/search.ts" })];

before(async () => {
  const response = (await check({
    operation: "tools",
    repository: { files },
    event,
    calls: [{ id: "1", name: "read_file", arguments: { path: "src/search.ts" } }],
  })) as { results: { evidence: { id: string }[] }[] };
  sourceRef = response.results[0].evidence[0].id;
});

test("подставная модель проходит через Runner SDK и получает принятый отчёт", async () => {
  const result = await investigate([...read, report(key, [eventRef, sourceRef])]);
  assert.equal(result.stop, "COMPLETE");
  assert.equal(result.mode, "mock");
  assert.equal(result.incidentKey, key);
  assert.deepEqual(result.validationErrors, []);
  assert.deepEqual(
    result.evidence.map((item) => item.id),
    [eventRef, sourceRef],
  );
  assert.deepEqual(
    result.trace.map((item) => [item.name, item.result.ok]),
    [
      ["read_event", true],
      ["read_file", true],
    ],
  );
  assert.deepEqual([result.turns, result.calls], [3, 2]);
  assert.equal(result.report?.incidentKey, key);
  assert.deepEqual([result.inputTokens, result.outputTokens], [null, null]);
});

test("отклонённый отчёт возвращается модели, код отказа сохраняется", async () => {
  const fixed = { ...report(key, [eventRef, sourceRef]), inputTokens: 7, outputTokens: 3 };
  const result = await investigate([
    ...read,
    report(key, ["source:src/other.ts:1-80:000000000000"]),
    fixed,
  ]);
  assert.equal(result.stop, "COMPLETE");
  assert.deepEqual(result.validationErrors, ["UNKNOWN_EVIDENCE"]);
  assert.equal(result.turns, 4);
});

test("коды отклонения идут в порядке контракта", async () => {
  const cases: [string, unknown[]][] = [
    ["INVALID_REPORT", [...read, report("другой-ключ", [eventRef])]],
    ["INVALID_REPORT", [...read, report(key, [eventRef], { title: "x".repeat(201) })]],
    ["INVALID_REPORT", [...read, report(key, [eventRef], { decision: "merge" })]],
    ["INVALID_REPORT", [...read, { report: "не JSON" }]],
    ["UNKNOWN_EVIDENCE", [...read, report(key, [])]],
    ["EVENT_EVIDENCE_REQUIRED", [...read, report(key, [sourceRef])]],
    ["SOURCE_EVIDENCE_REQUIRED", [call("read_event"), report(key, [eventRef])]],
  ];
  for (const [code, replies] of cases) {
    const result = await investigate(replies, { maxTurns: replies.length });
    assert.equal(result.validationErrors[0], code);
    assert.equal(result.report, null);
    assert.equal(result.stop, "TURN_BUDGET");
  }
});

test("зацикленная модель останавливается по лимиту обращений или инструментов", async () => {
  const turns = await investigate([call("read_event")], { maxTurns: 3 });
  assert.deepEqual([turns.stop, turns.turns, turns.calls], ["TURN_BUDGET", 3, 3]);
  const tools = await investigate([call("read_event")], { maxToolCalls: 2 });
  assert.deepEqual([tools.stop, tools.calls], ["TOOL_BUDGET", 2]);
  const total = await investigate([call("read_event")], { maxModelCalls: 2 });
  assert.deepEqual([total.stop, total.turns], ["MODEL_BUDGET", 2]);
  const time = await investigate([call("read_event")], {
    timeoutMs: 1,
    maxTurns: 1e6,
    maxToolCalls: 1e6,
    maxModelCalls: 1e6,
  });
  assert.equal(time.stop, "TIME_BUDGET");
});

test("пустой ответ модели останавливает этап, расход остаётся неизвестным", async () => {
  const result = await investigate([call("read_event"), { calls: [] }]);
  assert.equal(result.stop, "EMPTY_MODEL_REPLY");
  const first = await investigate([{ calls: [] }]);
  assert.equal(first.stop, "EMPTY_MODEL_REPLY");
  assert.deepEqual([first.turns, first.inputTokens, first.outputTokens], [1, null, null]);
  const half = { ...report(key, [eventRef, sourceRef]), inputTokens: 7 };
  const partial = await investigate([...read.map((item) => ({ ...item, inputTokens: 1 })), half]);
  assert.deepEqual([partial.inputTokens, partial.outputTokens, partial.costUsd], [9, null, null]);
});

test("вызов с аргументами не в JSON попадает в журнал и расходует лимит", async () => {
  const broken = { calls: [{ id: "a", name: "read_file", arguments: "oops" }] };
  const result = await investigate([broken], { maxToolCalls: 2, maxTurns: 6 });
  assert.equal(result.stop, "TOOL_BUDGET");
  assert.equal(result.calls, 2);
  assert.deepEqual(
    result.trace.map((item) => [item.name, item.args, (item.result as { error: string }).error]),
    [
      ["read_file", "oops", "INVALID_ARGUMENTS"],
      ["read_file", "oops", "INVALID_ARGUMENTS"],
    ],
  );
});

test("запись и неизвестный инструмент на расследовании получают отказ в журнале", async () => {
  const calls = [
    { id: "a", name: "write_file", arguments: { path: "src/search.ts", content: "" } },
    { id: "b", name: "shell", arguments: { command: "cat .env" } },
    { id: "c", name: "read_file", arguments: { path: ".env" } },
  ];
  const result = await investigate([{ calls }, ...read, report(key, [eventRef, sourceRef])]);
  assert.equal(result.stop, "COMPLETE");
  assert.deepEqual(
    result.trace.slice(0, 3).map((item) => [item.name, (item.result as { error: string }).error]),
    [
      ["write_file", "TOOL_DENIED"],
      ["shell", "TOOL_DENIED"],
      ["read_file", "PATH_DENIED"],
    ],
  );
  assert.deepEqual(result.trace[1].args, { command: "cat .env" });
});

test("настоящий провайдер без ключа не запускается", async () => {
  const response = await check({
    operation: "investigate",
    repository: { files },
    event,
    model: { provider: "openai", id: "any-model" },
  });
  assert.equal((response as Result).error, "MODEL_API_KEY_REQUIRED");
});
