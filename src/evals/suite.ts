import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { CheckError, hash, isRecord } from "../config.ts";
import { ALL_TOOLS, toolsHash } from "../tools.ts";
import { runWorkflow, type RunResult } from "../workflow.ts";
import { grade, graderHash, type Grade, type Label } from "./grade.ts";

export const SUITE_VERSION = "1";

type Case = { id: string; input: Record<string, unknown>; label: Label };
type Row = { caseId: string; repeat: number; run: RunResult; grade: Grade };

export type SuiteInput = {
  cases?: unknown;
  repeats?: unknown;
  maxAttempts?: unknown;
  maxModelCalls?: unknown;
  maxDurationMs?: unknown;
  checkpointPath?: unknown;
  resume?: unknown;
  agentVersion?: unknown;
};

const limit = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : Infinity;

function modelCalls(run: RunResult): number {
  return (run.investigation?.turns ?? 0) + (run.repair?.turns ?? 0);
}

function total(rows: Row[], field: "inputTokens" | "outputTokens" | "costUsd"): number | null {
  let sum: number | null = 0;
  for (const row of rows) {
    for (const stage of [row.run.investigation, row.run.repair]) {
      if (!stage) continue;
      const value = stage[field];
      sum = sum === null || value === null ? null : sum + value;
    }
  }
  return sum;
}

function summary(rows: Row[], planned: number) {
  const part = (mode: string) => {
    const own = rows.filter((row) => row.run.mode === mode);
    return {
      attempts: own.length,
      successes: own.filter((row) => row.grade.success).length,
      // Попытка без завершённого этапа исправления или отказа остаётся в знаменателе.
      incomplete: own.filter((row) => !row.grade.completed).length,
    };
  };
  return {
    planned,
    live: part("live"),
    mock: part("mock"),
    inputTokens: total(rows, "inputTokens"),
    outputTokens: total(rows, "outputTokens"),
    costUsd: total(rows, "costUsd"),
  };
}

// Запускает случаи корпуса повторами. Каждая попытка получает новую рабочую копию и базу,
// идёт без публикации и сразу оценивается независимым грейдером.
export async function suite(input: SuiteInput) {
  const cases = (Array.isArray(input.cases) ? input.cases : []).filter(
    (item): item is Case =>
      isRecord(item) && typeof item.id === "string" && isRecord(item.input) && isRecord(item.label),
  );
  const repeats = Number(input.repeats);
  if (!cases.length || !Number.isInteger(repeats) || repeats < 1)
    throw new CheckError("INVALID_SUITE_INPUT");
  if (new Set(cases.map((item) => item.id)).size !== cases.length)
    throw new CheckError("DUPLICATE_CASE");
  const maxAttempts = limit(input.maxAttempts);
  const maxModelCalls = limit(input.maxModelCalls);
  const maxDurationMs = limit(input.maxDurationMs);
  const started = Date.now();

  const models = [
    ...new Set(cases.map((item) => String(record(item.input.model).id ?? "scripted"))),
  ];
  const head = {
    version: SUITE_VERSION,
    agentVersion: typeof input.agentVersion === "string" ? input.agentVersion : "unknown",
    model: models.join(","),
    configHash: hash(cases.map((item) => [item.id, item.input.config ?? {}, item.input.model])),
    corpusHash: hash(cases.map((item) => [item.id, item.input.repository, item.input.event])),
    labelsHash: hash(cases.map((item) => [item.id, item.label])),
    graderHash,
    toolsHash: toolsHash(ALL_TOOLS),
    applications: [
      ...new Set(cases.map((item) => String(record(item.input.repository).ref ?? "files"))),
    ],
    repeats,
    startedAt: new Date(started).toISOString(),
  };

  const previous = isRecord(input.resume) ? input.resume : null;
  const same = (field: "configHash" | "corpusHash" | "labelsHash" | "graderHash") =>
    previous?.[field] === head[field];
  if (
    previous &&
    !(same("configHash") && same("corpusHash") && same("labelsHash") && same("graderHash"))
  )
    throw new CheckError("CHECKPOINT_MISMATCH");
  const rows: Row[] = previous && Array.isArray(previous.rows) ? (previous.rows as Row[]) : [];
  const done = new Set(rows.map((row) => `${row.caseId}\0${row.repeat}`));
  const planned = cases.length * repeats;
  const path = typeof input.checkpointPath === "string" ? input.checkpointPath : null;

  const snapshot = (stop: string) => ({
    ...head,
    rows: [...rows],
    stop,
    summary: summary(rows, planned),
    durationMs: Date.now() - started,
  });
  let checkpoint = snapshot("RUNNING");
  let attempts = 0;
  let calls = 0;
  let stop = "COMPLETE";

  plan: for (let repeat = 0; repeat < repeats; repeat++) {
    for (const item of cases) {
      if (done.has(`${item.id}\0${repeat}`)) continue;
      if (attempts >= maxAttempts) stop = "ATTEMPT_BUDGET";
      else if (calls >= maxModelCalls) stop = "MODEL_BUDGET";
      else if (Date.now() - started >= maxDurationMs) stop = "TIME_BUDGET";
      if (stop !== "COMPLETE") break plan;
      attempts += 1;
      // Состояние прошлых запусков попытке не передаётся: statePath убирается, публикации нет.
      const { statePath: _state, github: _github, ...clean } = item.input;
      const run = await runWorkflow({ ...clean, dryRun: true });
      calls += modelCalls(run);
      const source = item.label.source ?? (item.input.repository as Label["source"]);
      rows.push({
        caseId: item.id,
        repeat,
        run,
        grade: await grade(run, { ...item.label, source }),
      });
      checkpoint = snapshot("RUNNING");
      if (path) {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(`${path}.tmp`, `${JSON.stringify(checkpoint)}\n`);
        await rename(`${path}.tmp`, path);
      }
    }
  }
  return { ...snapshot(stop), checkpoint };
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}
