import { CheckError, isRecord } from "../config.ts";

const VERDICTS = ["supported", "unsupported", "uncertain"];

type Side = {
  success: boolean;
  durationMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
};

// Сводит оценки судьи с ручными. Неопределённый ответ остаётся в знаменателе согласия.
export function calibrate(input: unknown) {
  const rows = Array.isArray(input) ? input.filter(isRecord) : [];
  const valid = (value: unknown) => typeof value === "string" && VERDICTS.includes(value);
  if (!rows.length || rows.some((row) => !valid(row.human) || !valid(row.predicted)))
    throw new CheckError("INVALID_CALIBRATION_ROWS");
  const count = (test: (row: Record<string, unknown>) => boolean) => rows.filter(test).length;
  return {
    count: rows.length,
    abstentions: count((row) => row.predicted === "uncertain"),
    agreement: count((row) => row.predicted === row.human) / rows.length,
    falseSupport: count((row) => row.predicted === "supported" && row.human === "unsupported"),
    falseRejection: count((row) => row.predicted === "unsupported" && row.human === "supported"),
  };
}

// Неизвестный расход одного этапа делает неизвестной всю сумму.
function spent(run: Record<string, unknown>, field: string): number | null {
  let sum: number | null = 0;
  for (const name of ["investigation", "repair"]) {
    if (!isRecord(run[name])) continue;
    const value = run[name][field];
    sum = sum === null || typeof value !== "number" ? null : sum + value;
  }
  return sum;
}

function side(row: Record<string, unknown>): Side {
  const run = isRecord(row.run) ? row.run : {};
  return {
    success: isRecord(row.grade) && row.grade.success === true,
    durationMs: typeof run.durationMs === "number" ? run.durationMs : null,
    inputTokens: spent(run, "inputTokens"),
    outputTokens: spent(run, "outputTokens"),
    costUsd: spent(run, "costUsd"),
  };
}

function indexRows(report: Record<string, unknown>): Map<string, Record<string, unknown>> {
  const rows = new Map<string, Record<string, unknown>>();
  for (const row of Array.isArray(report.rows) ? report.rows.filter(isRecord) : []) {
    if (isRecord(row.run) && row.run.mode !== "live") throw new CheckError("MOCK_IS_NOT_QUALITY");
    const key = JSON.stringify([row.caseId, row.repeat]);
    if (rows.has(key)) throw new CheckError("DUPLICATE_PAIR", key);
    rows.set(key, row);
  }
  return rows;
}

function generator(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

// Сравнивает два отчёта suite по парам «случай, повтор». Повторы одного случая зависимы,
// поэтому bootstrap выбирает случаи целиком.
export function compare(leftInput: unknown, rightInput: unknown, seedInput?: unknown) {
  if (!isRecord(leftInput) || !isRecord(rightInput)) throw new CheckError("INVALID_SUITE_REPORT");
  for (const field of ["corpusHash", "labelsHash", "graderHash"]) {
    if (typeof leftInput[field] !== "string" || leftInput[field] !== rightInput[field])
      throw new CheckError("SUITE_VERSION_MISMATCH", field);
  }
  const [left, right] = [indexRows(leftInput), indexRows(rightInput)];
  if (!left.size) throw new CheckError("INCOMPLETE_PAIRS", "no rows");
  if (left.size !== right.size || [...left.keys()].some((key) => !right.has(key)))
    throw new CheckError("INCOMPLETE_PAIRS");

  const pairs = [...left.entries()].map(([key, row]) => ({
    caseId: String(row.caseId),
    repeat: Number(row.repeat),
    left: side(row),
    right: side(right.get(key)!),
  }));
  const score = (items: typeof pairs) => {
    const wins = items.filter((pair) => pair.right.success && !pair.left.success).length;
    const regressions = items.filter((pair) => pair.left.success && !pair.right.success).length;
    return { wins, regressions, delta: (wins - regressions) / items.length };
  };
  const cases = [...new Set(pairs.map((pair) => pair.caseId))];
  const seed = typeof seedInput === "number" && Number.isInteger(seedInput) ? seedInput : 20261225;
  const random = generator(seed);
  const deltas: number[] = [];
  for (let round = 0; round < 2000; round++) {
    const sample = cases.map(() => cases[Math.floor(random() * cases.length)]);
    deltas.push(score(sample.flatMap((id) => pairs.filter((pair) => pair.caseId === id))).delta);
  }
  deltas.sort((a, b) => a - b);
  const at = (share: number) =>
    deltas[Math.min(deltas.length - 1, Math.floor(share * deltas.length))];
  return {
    count: pairs.length,
    cases: cases.length,
    ...score(pairs),
    interval95: [at(0.025), at(0.975)],
    seed,
    leftSuccesses: pairs.filter((pair) => pair.left.success).length,
    rightSuccesses: pairs.filter((pair) => pair.right.success).length,
    leftConfigHash: leftInput.configHash,
    rightConfigHash: rightInput.configHash,
    pairs,
  };
}
