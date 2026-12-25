import {
  Agent,
  MaxTurnsExceededError,
  Runner,
  tool,
  type AgentInputItem,
  type Model,
} from "@openai/agents";
import type { Config } from "./config.ts";
import { spentOf, StageStop, type Spent } from "./model.ts";
import { parseReport, type Report } from "./report.ts";
import { callTool, forModel, TOOLS, toolsHash } from "./tools.ts";
import type { Evidence, ToolContext, ToolName, ToolResult } from "./tools.ts";

export type RunMeter = { modelCalls: number };

export type StageResult = {
  stop: string;
  report: Report | null;
  validationErrors: string[];
  evidence: Evidence[];
  trace: { name: string; args: unknown; result: ToolResult }[];
  calls: number;
  turns: number;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  toolsHash: string;
  durationMs: number;
  error?: string;
};

type StageOptions = {
  name: string;
  model: Model;
  meter: RunMeter;
  config: Config;
  tools: readonly ToolName[];
  context: Omit<ToolContext, "signal" | "deadline">;
  instructions: string;
  prompt: string;
  known: Evidence[];
  validate: (report: unknown, evidence: Evidence[]) => string | null;
};

const HINTS: Record<string, string> = {
  INVALID_REPORT:
    "Нужен один JSON-объект с полями incidentKey, title, facts, hypotheses, questions, action; ключ инцидента совпадает с заданным, название до 200 символов, у гипотезы есть check.",
  UNKNOWN_EVIDENCE:
    "У каждого факта и гипотезы есть непустые claim и refs, а refs содержит только полученные идентификаторы.",
  EVENT_EVIDENCE_REQUIRED: "Хотя бы один факт ссылается на событие: вызови read_event.",
  SOURCE_EVIDENCE_REQUIRED: "До отчёта прочитай исходник через read_file.",
};

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export async function runStage(options: StageOptions): Promise<StageResult> {
  const { config, meter } = options;
  const started = Date.now();
  const deadline = started + config.timeoutMs;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  const context: ToolContext = { ...options.context, signal: controller.signal, deadline };

  const evidence = new Map<string, Evidence>();
  const trace: (StageResult["trace"][number] & { order: number })[] = [];
  const validationErrors: string[] = [];
  const requested = new Map<string, { args: unknown; order: number }>();
  const broken = new Set<string>();
  // Неизвестный расход одного обращения делает неизвестной всю сумму: null вместо нуля.
  const spent: Spent = { input: 0, output: 0, cost: 0 };
  const account = (part: Spent) => {
    for (const field of ["input", "output", "cost"] as const) {
      const [sum, value] = [spent[field], part[field]];
      spent[field] = sum === null || value === null ? null : sum + value;
    }
  };
  let turns = 0;
  let calls = 0;
  let pending: string | null = null;

  const overBudget = () => {
    if (calls < config.maxToolCalls) return false;
    pending = "TOOL_BUDGET";
    controller.abort();
    return true;
  };
  const denied = JSON.stringify({ ok: false, error: "TOOL_BUDGET" });

  const guarded: Model = {
    async getResponse(request) {
      if (!pending && Date.now() >= deadline) pending = "TIME_BUDGET";
      if (!pending && turns >= config.maxTurns) pending = "TURN_BUDGET";
      if (!pending && meter.modelCalls >= config.maxModelCalls) pending = "MODEL_BUDGET";
      if (pending) throw new StageStop(pending);
      turns += 1;
      meter.modelCalls += 1;
      try {
        const response = await options.model.getResponse(request);
        account(spentOf(response));
        for (const item of response.output) {
          if (item.type !== "function_call") continue;
          const args = parseJson(item.arguments);
          requested.set(item.callId, { args: args ?? item.arguments, order: requested.size });
          if (args !== undefined) continue;
          // SDK не зовёт инструмент с аргументами не в JSON: вызов помечается и получает отказ в execute.
          broken.add(item.callId);
          item.arguments = "{}";
        }
        return response;
      } catch (error) {
        account({ input: null, output: null, cost: null });
        if (error instanceof StageStop) pending = error.code;
        throw error;
      }
    },
    getStreamedResponse() {
      throw new Error("STREAMING_NOT_USED");
    },
  };

  // Отказ до исполнения инструмента: вызов расходует лимит и попадает в журнал.
  const refuse = (name: string, callId: string | undefined, error: string) => {
    if (overBudget()) return denied;
    calls += 1;
    const call = requested.get(callId ?? "");
    const result: ToolResult = { ok: false, error };
    trace.push({ name, args: call?.args ?? {}, result, order: call?.order ?? requested.size });
    return JSON.stringify(result);
  };

  const tools = options.tools.map((name) =>
    tool({
      name,
      description: TOOLS[name].description,
      parameters: TOOLS[name].parameters,
      strict: false,
      execute: async (input: unknown, _run, details) => {
        const callId = details?.toolCall?.callId ?? "";
        if (broken.has(callId)) return refuse(name, callId, "INVALID_ARGUMENTS");
        if (overBudget()) return denied;
        calls += 1;
        const result = await callTool(context, options.tools, name, input);
        const order = requested.get(callId)?.order ?? requested.size;
        trace.push({ name, args: input, result, order });
        if (result.ok) for (const item of result.evidence ?? []) evidence.set(item.id, item);
        return forModel(result);
      },
      errorFunction: () => JSON.stringify({ ok: false, error: "INVALID_ARGUMENTS" }),
    }),
  );

  const runner = new Runner({
    tracingDisabled: true,
    toolExecution: { maxFunctionToolConcurrency: 1 },
    toolNotFoundBehavior: "return_error_to_model",
    toolErrorFormatter: ({ kind, toolName, callId }) =>
      kind === "tool_not_found" ? refuse(toolName, callId, "TOOL_DENIED") : undefined,
  });
  const agent = new Agent({
    name: options.name,
    instructions: options.instructions,
    model: guarded,
    tools,
    // Стоимость обращения провайдер отдаёт только в исходном учёте.
    modelSettings: { preserveRawUsage: true },
  });

  let stop = "";
  let report: Report | null = null;
  let failure: string | undefined;
  let input: string | AgentInputItem[] = options.prompt;
  const attempt = (value: string | AgentInputItem[]) =>
    runner.run(agent, value, { maxTurns: config.maxTurns + 1, signal: controller.signal });
  try {
    while (!stop) {
      const result: Awaited<ReturnType<typeof attempt>> = await attempt(input);
      const output: unknown = result.finalOutput;
      if (typeof output !== "string" || !output.trim()) {
        stop = "EMPTY_MODEL_REPLY";
        break;
      }
      const proposed = parseReport(output);
      const code = options.validate(proposed, [...options.known, ...evidence.values()]);
      if (!code) {
        report = proposed as Report;
        stop = "COMPLETE";
        break;
      }
      validationErrors.push(code);
      const ids = [...options.known, ...evidence.values()].map((item) => item.id);
      const content = `Отчёт отклонён: ${code}. ${HINTS[code] ?? ""} Доступные свидетельства: ${ids.join(", ") || "нет"}. Верни исправленный отчёт целиком.`;
      input = [...result.history, { role: "user", content }];
    }
  } catch (error) {
    if (pending) stop = pending;
    else if (error instanceof MaxTurnsExceededError) stop = "TURN_BUDGET";
    else if (Date.now() >= deadline) stop = "TIME_BUDGET";
    else {
      stop = "MODEL_ERROR";
      failure = String((error as Error)?.message ?? error).slice(0, 1000);
    }
  } finally {
    clearTimeout(timer);
  }

  return {
    stop,
    report,
    validationErrors,
    evidence: [...evidence.values()],
    // Отказ неизвестного инструмента SDK формирует после остальных вызовов: журнал возвращается к порядку модели.
    trace: trace.toSorted((a, b) => a.order - b.order).map(({ order: _order, ...entry }) => entry),
    calls,
    turns,
    inputTokens: spent.input,
    outputTokens: spent.output,
    costUsd: spent.cost,
    toolsHash: toolsHash(options.tools),
    durationMs: Date.now() - started,
    ...(failure ? { error: failure } : {}),
  };
}
