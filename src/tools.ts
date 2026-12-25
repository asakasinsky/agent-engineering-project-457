import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { hash, isRecord, type Config } from "./config.ts";
import type { SdkEvent } from "./incident.ts";
import { listFiles, resolveRead, resolveWrite, type Workspace } from "./workspace.ts";
import { runChecks, verifyApp } from "./app.ts";

export type Evidence = { id: string; kind: string; value: unknown };

export type ToolResult =
  | { ok: true; data: unknown; evidence?: Evidence[] }
  | { ok: false; error: string; truncated?: true; detail?: string };

export type ToolContext = {
  workspace: Workspace;
  event: SdkEvent;
  config: Config;
  signal?: AbortSignal;
  deadline?: number;
};

const FILE_BYTES = 128_000;
const RANGE_LINES = 80;

export type ToolName =
  | "read_event"
  | "list_files"
  | "read_file"
  | "write_file"
  | "run_checks"
  | "verify_app";

type ToolSpec = {
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, { type: string; description: string }>;
    required: string[];
    additionalProperties: true;
  };
};

const noArguments: ToolSpec["parameters"] = {
  type: "object",
  properties: {},
  required: [],
  additionalProperties: true,
};

export const TOOLS: Record<ToolName, ToolSpec> = {
  read_event: {
    description:
      "Возвращает событие ошибки, с которого начат разбор, и идентификатор свидетельства event:EVENT_ID.",
    parameters: noArguments,
  },
  list_files: {
    description: "Возвращает отсортированный список путей приложения, доступных для чтения.",
    parameters: noArguments,
  },
  read_file: {
    description:
      "Читает строки файла приложения. Один вызов возвращает не более 80 строк, обе границы входят в диапазон, нумерация с единицы. Без from и to читаются строки 1-80. Возвращает идентификатор свидетельства source:ПУТЬ:FROM-TO:ХЕШ.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Путь от корня приложения, например src/search.ts" },
        from: { type: "integer", description: "Первая строка диапазона" },
        to: { type: "integer", description: "Последняя строка диапазона" },
      },
      required: ["path"],
      additionalProperties: true,
    },
  },
  write_file: {
    description:
      "Записывает полное содержимое файла в src, public или tests рабочей копии. Существующие тесты и src/telemetry.ts менять нельзя. Новый тест создаётся в tests/ с именем *.test.ts.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Путь от корня приложения" },
        content: { type: "string", description: "Полное новое содержимое файла" },
      },
      required: ["path", "content"],
      additionalProperties: true,
    },
  },
  run_checks: {
    description:
      "Форматирует изменённые файлы, затем запускает тесты и линтер приложения в рабочей копии. Возвращает passed и вывод первой неудачной команды.",
    parameters: noArguments,
  },
  verify_app: {
    description:
      "Поднимает приложение из рабочей копии с чистой базой и повторяет пользовательский сценарий инцидента и контрольные запросы. Возвращает результат каждого запроса.",
    parameters: noArguments,
  },
};

export const READ_TOOLS: ToolName[] = ["read_event", "list_files", "read_file"];
export const ALL_TOOLS: ToolName[] = [...READ_TOOLS, "write_file", "run_checks", "verify_app"];

export function toolsHash(names: readonly ToolName[]): string {
  return hash(names.map((name) => [name, TOOLS[name]]));
}

function lineNumber(value: unknown, fallback: number): number | null {
  if (value === undefined || value === null) return fallback;
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : null;
}

async function readFileTool(
  context: ToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const from = lineNumber(args.from, 1);
  const to = from === null ? null : lineNumber(args.to, from + RANGE_LINES - 1);
  if (from === null || to === null || to < from) return { ok: false, error: "INVALID_ARGUMENTS" };
  if (to - from >= RANGE_LINES) return { ok: false, error: "LINE_LIMIT" };
  let target: string | null;
  try {
    target = await resolveRead(context.workspace, args.path);
  } catch {
    return { ok: false, error: "FILE_NOT_FOUND" };
  }
  if (!target) return { ok: false, error: "PATH_DENIED" };
  const info = await stat(target);
  if (!info.isFile()) return { ok: false, error: "FILE_NOT_FOUND" };
  if (info.size > FILE_BYTES) return { ok: false, error: "FILE_LIMIT" };
  const lines = (await readFile(target, "utf8")).split("\n").slice(from - 1, to);
  const data = { path: args.path as string, from, lines };
  const id = `source:${data.path}:${from}-${to}:${hash([data.path, from, to, lines], 12)}`;
  return { ok: true, data, evidence: [{ id, kind: "source", value: data }] };
}

async function writeFileTool(
  context: ToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  if (typeof args.content !== "string") return { ok: false, error: "INVALID_ARGUMENTS" };
  const target = await resolveWrite(context.workspace, args.path);
  if (!target) return { ok: false, error: "PATH_DENIED" };
  if (Buffer.byteLength(args.content) > FILE_BYTES) return { ok: false, error: "FILE_LIMIT" };
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, args.content);
  return { ok: true, data: { written: args.path } };
}

async function dispatch(
  context: ToolContext,
  name: ToolName,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  switch (name) {
    case "read_event": {
      const id = `event:${context.event.event_id}`;
      return {
        ok: true,
        data: context.event,
        evidence: [{ id, kind: "event", value: context.event }],
      };
    }
    case "list_files":
      return { ok: true, data: await listFiles(context.workspace) };
    case "read_file":
      return readFileTool(context, args);
    case "write_file":
      return writeFileTool(context, args);
    case "run_checks":
      return { ok: true, data: await runChecks(context) };
    case "verify_app": {
      const verification = await verifyApp(context);
      const evidence = [
        { id: `verification:${verification.runId}`, kind: "verification", value: verification },
      ];
      return { ok: true, data: verification, evidence };
    }
  }
}

export async function callTool(
  context: ToolContext,
  allowed: readonly ToolName[],
  name: string,
  args: unknown,
): Promise<ToolResult> {
  if (!allowed.includes(name as ToolName)) return { ok: false, error: "TOOL_DENIED" };
  let result: ToolResult;
  try {
    result = await dispatch(context, name as ToolName, isRecord(args) ? args : {});
  } catch (error) {
    const code = isRecord(error) && typeof error.code === "string" ? error.code : "TOOL_FAILED";
    result = { ok: false, error: code, detail: (error as Error).message?.slice(0, 2000) };
  }
  if (Buffer.byteLength(JSON.stringify(result)) > context.config.outputBytes) {
    return { ok: false, error: "OUTPUT_LIMIT: request a narrower range", truncated: true };
  }
  return result;
}

// Модель получает идентификатор свидетельства без копии данных, которые уже лежат в data.
export function forModel(result: ToolResult): string {
  if (!result.ok || !result.evidence) return JSON.stringify(result);
  const evidence = result.evidence.map(({ id, kind }) => ({ id, kind }));
  return JSON.stringify({ ...result, evidence });
}
