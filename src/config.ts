import { createHash } from "node:crypto";

export type Config = {
  maxTurns: number;
  maxToolCalls: number;
  maxModelCalls: number;
  timeoutMs: number;
  outputBytes: number;
  system?: string;
  investigateUnrouted?: boolean;
};

const defaults: Config = {
  maxTurns: 25,
  maxToolCalls: 50,
  maxModelCalls: 40,
  timeoutMs: 600_000,
  outputBytes: 26_000,
};

// Ошибка операции: её код уходит в поле error ответа или в stop результата.
export class CheckError extends Error {
  code: string;
  detail?: string;
  constructor(code: string, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
    this.detail = detail;
  }
}

export function resolveConfig(input: unknown): Config {
  const config = { ...defaults };
  if (!input || typeof input !== "object") return config;
  const source = input as Record<string, unknown>;
  for (const key of [
    "maxTurns",
    "maxToolCalls",
    "maxModelCalls",
    "timeoutMs",
    "outputBytes",
  ] as const) {
    const value = source[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) config[key] = value;
  }
  // setTimeout принимает задержку до 2^31-1 мс, большее значение срабатывает сразу.
  config.timeoutMs = Math.min(config.timeoutMs, 2_147_483_647);
  if (typeof source.system === "string" && source.system.trim()) config.system = source.system;
  if (source.investigateUnrouted === true) config.investigateUnrouted = true;
  return config;
}

export function hash(value: unknown, length = 16): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, length);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
