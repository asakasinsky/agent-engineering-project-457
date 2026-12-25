import assert from "node:assert/strict";
import { test } from "node:test";
import { incidentKey, ingest } from "../src/incident.ts";
import { check } from "../src/operations.ts";
import { eventFor, eventsText } from "./helpers.ts";

const search = eventFor("/api/search");

test("ключ инцидента совпадает с примером контракта", () => {
  assert.equal(incidentKey(search), "49f826090fbbb527d9218cc6");
});

test("ключ не зависит от события, времени, релиза, запуска и номера строки", () => {
  const other = structuredClone(search);
  Object.assign(other, {
    event_id: "another",
    timestamp: "2026-01-01T00:00:00Z",
    release: "other-release",
  });
  other.tags = { ...other.tags, run_id: "second-run", request_id: "r2" };
  for (const frame of other.exception!.values![0].stacktrace!.frames!) frame.lineno = 999;
  assert.equal(incidentKey(other), incidentKey(search));
});

test("другая функция того же файла даёт другую группу", () => {
  const other = structuredClone(search);
  other.exception!.values![0].stacktrace!.frames!.findLast((frame) => frame.in_app)!.function =
    "rankProducts";
  assert.notEqual(incidentKey(other), incidentKey(search));
});

test("ingest объединяет повторы, пропускает дубль event_id и сохраняет события рядом с битой строкой", async () => {
  const repeat = { ...search, event_id: "repeat-1" };
  const text = [
    eventsText.trim(),
    "{broken",
    JSON.stringify(search),
    JSON.stringify(repeat),
    '{"event_id":1}',
  ].join("\n");
  const result = (await check({ operation: "ingest", events: text })) as ReturnType<typeof ingest>;
  assert.deepEqual(
    result.incidents.map((incident) => [incident.route, incident.type, incident.events.length]),
    [
      ["/api/search", "Error", 2],
      ["/api/cart", "TypeError", 1],
      ["/api/orders", "TypeError", 1],
    ],
  );
  assert.deepEqual(
    result.rejected.map((item) => item.line),
    [4, 7],
  );
  assert.equal(result.incidents[0].message, "Missing required search parameter q");
});

test("строка с неверной формой стека отклоняется, остальные события остаются", async () => {
  const shapes = [[null], {}, "x", [{ filename: 5, in_app: true }]];
  const lines = shapes.map((frames, index) => {
    const event = structuredClone(search) as { event_id: string; exception: any };
    event.event_id = `bad-${index}`;
    event.exception.values[0].stacktrace.frames = frames;
    return JSON.stringify(event);
  });
  const text = [JSON.stringify(search), ...lines].join("\n");
  const result = (await check({ operation: "ingest", events: text })) as ReturnType<typeof ingest>;
  assert.equal(result.incidents.length, 1);
  assert.deepEqual(
    result.rejected.map((item) => item.line),
    [2, 3, 4, 5],
  );
});

test("ingest отбирает события по запуску и релизу", () => {
  const second = { ...search, event_id: "second", tags: { ...search.tags, run_id: "second-run" } };
  const text = `${JSON.stringify(search)}\n${JSON.stringify(second)}\n`;
  assert.equal(ingest(text, { runId: "second-run" }).incidents[0].events[0].event_id, "second");
  assert.equal(ingest(text, { release: "unknown" }).incidents.length, 0);
  assert.equal(ingest(text, { release: search.release }).incidents[0].events.length, 2);
});
