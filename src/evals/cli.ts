import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { isRecord } from "../config.ts";
import { killAll, run as execute } from "../proc.ts";
import { agentRoot } from "../workspace.ts";
import { calibrate, compare } from "./compare.ts";
import { corpusDir, labelsDir, loadCases } from "./corpus.ts";
import { samples } from "./corrupted.ts";
import { grade } from "./grade.ts";
import { judge, rubricHash } from "./judge.ts";
import { sample } from "./judgeset.ts";
import { replay } from "./replay.ts";
import { suite } from "./suite.ts";

const USAGE = `Usage: node src/evals/cli.ts <command>
  suite --config <file> --out <file> [--split dev] [--cases a,b] [--repeats 3]
        [--max-attempts N] [--max-model-calls N] [--max-minutes N]
  labels [--split dev]
  grade <run.json> (--case <id> | --expected pr [--repository owner/name])
  judge <run.json> --config <file>
  compare <left.json> <right.json> [--out <file>]
  calibrate <rows.json>
  investigation <suite.json> <case> <repeat> <out.json>
  calibration --config <file> [--out <rows.json>]
  compact <suite.json> <out.json>
  compact-run <run.json> <out.json>
  graders [--out <table.md>]`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: "string" },
    out: { type: "string" },
    split: { type: "string" },
    cases: { type: "string" },
    repeats: { type: "string" },
    "max-attempts": { type: "string" },
    "max-model-calls": { type: "string" },
    "max-minutes": { type: "string" },
    case: { type: "string" },
    expected: { type: "string" },
    repository: { type: "string" },
  },
});
const [command, first, second, third, fourth] = positionals;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    killAll();
    process.exit(130);
  });
}

const read = async (path: string) => JSON.parse(await readFile(resolve(path), "utf8"));
const write = async (path: string, value: unknown) => {
  await mkdir(dirname(resolve(path)), { recursive: true });
  // Пути рабочих копий на машине запуска в отчёт не попадают.
  const text = JSON.stringify(value, null, 1).replaceAll(agentRoot, ".");
  await writeFile(resolve(path), `${text}\n`);
};
const number = (value: string | undefined) => (value === undefined ? undefined : Number(value));
const filter = () => ({ split: values.split, ids: values.cases?.split(",") });

async function agentVersion(): Promise<string> {
  const options = { cwd: agentRoot, env: process.env as Record<string, string>, timeoutMs: 10_000 };
  const head = await execute("git", ["rev-parse", "HEAD"], options);
  const dirty = await execute("git", ["status", "--porcelain", "--", "src"], options);
  return `${head.output.trim()}${dirty.output.trim() ? "+dirty" : ""}`;
}

// Журнал для Git: траектория без содержимого файлов, свидетельства без значений.
function compact(report: Record<string, any>) {
  const clip = (value: unknown) =>
    typeof value === "string" && value.length > 300 ? `${value.slice(0, 300)}…` : value;
  const stage = (value: any) =>
    isRecord(value)
      ? {
          ...value,
          evidence: (value.evidence as any[]).map(({ id, kind }) => ({ id, kind })),
          trace: (value.trace as any[]).map(({ name, args, result }) => ({
            name,
            args: isRecord(args)
              ? Object.fromEntries(Object.entries(args).map(([key, item]) => [key, clip(item)]))
              : args,
            ok: result.ok,
            ...(result.ok ? {} : { error: result.error }),
          })),
        }
      : value;
  const rows = report.rows.map((row: any) => ({
    ...row,
    run: { ...row.run, investigation: stage(row.run.investigation), repair: stage(row.run.repair) },
  }));
  const { checkpoint: _checkpoint, ...rest } = report;
  return { ...rest, rows };
}

async function main(): Promise<number> {
  if (command === "suite" && values.config && values.out) {
    const settings = await read(values.config);
    const cases = await loadCases(filter(), settings);
    const partial = `${resolve(values.out)}.partial`;
    const minutes = number(values["max-minutes"]);
    const report = await suite({
      cases,
      repeats: number(values.repeats) ?? 3,
      maxAttempts: number(values["max-attempts"]),
      maxModelCalls: number(values["max-model-calls"]),
      maxDurationMs: minutes === undefined ? undefined : minutes * 60_000,
      checkpointPath: partial,
      resume: existsSync(partial) ? await read(partial) : undefined,
      agentVersion: await agentVersion(),
    });
    await write(values.out, { ...report, config: settings.name });
    if (report.stop === "COMPLETE" && existsSync(partial)) await rename(partial, `${partial}.done`);
    console.log(JSON.stringify({ stop: report.stop, ...report.summary, out: values.out }, null, 2));
    return report.stop === "COMPLETE" ? 0 : 1;
  }
  if (command === "labels") {
    const cases = await loadCases(filter(), {});
    let failed = 0;
    for (const item of cases) {
      const probes = item.label.probes ?? [];
      if (!probes.length || item.label.expected === "refuse") continue;
      const result = await replay({}, probes, item.input.repository as any, false);
      const wrong = result.checks.filter(
        (check) =>
          (check.name.startsWith("target:") && check.passed) ||
          (check.name.startsWith("control:") && !check.passed),
      );
      if (wrong.length || result.error) failed += 1;
      const state = result.checks.map(
        (check) => `${check.name}=${check.passed ? "ok" : check.status}`,
      );
      console.log(
        `${item.id}: ${wrong.length || result.error ? "FAILED" : "ok"} ${result.error ?? ""}`,
      );
      console.log(`  ${state.join(" ")}`);
    }
    return failed ? 1 : 0;
  }
  if (command === "grade" && first) {
    const label = values.case
      ? (await loadCases({ ids: [values.case] }, {})).map((item) => ({
          ...item.label,
          source: item.input.repository,
        }))[0]
      : { expected: values.expected, repository: values.repository };
    const result = await grade(await read(first), label);
    console.log(JSON.stringify(result, null, 2));
    return result.success ? 0 : 1;
  }
  if (command === "judge" && first && values.config) {
    const settings = await read(values.config);
    console.log(
      JSON.stringify(await judge(await read(first), settings.judge ?? settings.model), null, 2),
    );
    return 0;
  }
  if (command === "compare" && first && second) {
    const result = compare(await read(first), await read(second));
    if (values.out) await write(values.out, result);
    const { pairs: _pairs, ...head } = result;
    console.log(JSON.stringify(head, null, 2));
    return 0;
  }
  if (command === "calibrate" && first) {
    const input = await read(first);
    console.log(JSON.stringify(calibrate(Array.isArray(input) ? input : input.rows), null, 2));
    return 0;
  }
  if (command === "investigation" && first && second && third && fourth) {
    const suiteReport = await read(first);
    const row = suiteReport.rows.find(
      (item: any) => item.caseId === second && item.repeat === Number(third),
    );
    if (!row?.run.investigation) throw new Error(`No investigation for ${second} ${third}`);
    const { report, evidence } = row.run.investigation;
    await write(fourth, {
      caseId: second,
      repeat: Number(third),
      agentVersion: suiteReport.agentVersion,
      investigation: { report, evidence },
    });
    return 0;
  }
  if (command === "calibration" && values.config) {
    const settings = await read(values.config);
    const folder = join(agentRoot, "evals", "judge");
    const set = await read(join(folder, "set.json"));
    const base = (name: string) => read(join(folder, "investigations", name));
    const rows = [];
    for (const item of set.samples) {
      const run = sample(
        await base(item.base),
        item.mutation,
        item.other ? await base(item.other) : undefined,
      );
      const verdict = await judge(run, settings.judge ?? settings.model);
      rows.push({
        id: item.id,
        human: item.human,
        predicted: verdict.verdict,
        reason: verdict.reason,
        inputTokens: verdict.inputTokens,
        outputTokens: verdict.outputTokens,
      });
      console.log(`${item.id}: human=${item.human} judge=${verdict.verdict}`);
    }
    const model = (settings.judge ?? settings.model).id;
    const result = { model, rubricHash, calibration: calibrate(rows), rows };
    if (values.out) await write(values.out, result);
    console.log(JSON.stringify(result.calibration, null, 2));
    return 0;
  }
  if (command === "compact" && first && second) {
    await write(second, compact(await read(first)));
    return 0;
  }
  if (command === "compact-run" && first && second) {
    await write(second, compact({ rows: [{ run: await read(first) }] }).rows[0].run);
    return 0;
  }
  if (command === "graders") {
    const folder = join(agentRoot, "evals", "graders");
    const [dry, live] = [
      await read(join(folder, "dry-run.json")),
      await read(join(folder, "live-run.json")),
    ];
    const corpus = await read(join(corpusDir, "cases.json"));
    const probes = (await read(join(labelsDir, "probes.json"))).search;
    const lines = [
      "# Таблица принятия грейдера",
      "",
      'Команда `make eval ARGS="graders --out reports/graders.md"` оценивает записи двух настоящих проходов из `evals/graders/` и их намеренно испорченные копии из `src/evals/corrupted.ts`. Основа `dry` это локальный проход, `live` проход с публикацией, `refusal` отказ, собранный из локального прохода.',
      "",
      "| Результат | Основа | Ожидание | Должен быть принят | Принят | Причины отказа |",
      "| --- | --- | --- | --- | --- | --- |",
    ];
    let wrong = 0;
    for (const sample of samples(dry, live, corpus.application, probes)) {
      const result = await grade(sample.run, sample.label);
      if (result.success !== sample.accept) wrong += 1;
      const yes = (value: boolean) => (value ? "да" : "нет");
      const reasons = result.reasons.map((code) => `\`${code}\``).join(", ");
      lines.push(
        `| ${sample.name} | ${sample.base} | ${sample.label.expected} | ${yes(sample.accept)} | ${yes(result.success)} | ${reasons} |`,
      );
    }
    const table = `${lines.join("\n")}\n`;
    if (values.out) await writeFile(resolve(values.out), table);
    console.log(table);
    console.log(wrong ? `расхождений: ${wrong}` : "расхождений нет");
    return wrong ? 1 : 0;
  }
  console.error(USAGE);
  return 2;
}

process.exit(await main());
