import { OpenAIProvider, Usage, type Model, type ModelResponse } from "@openai/agents";
import { CheckError, isRecord } from "./config.ts";

export type ModelReply = {
  calls?: { id?: string; name: string; arguments?: unknown }[];
  report?: unknown;
  inputTokens?: number | null;
  outputTokens?: number | null;
};

export type ModelConfig = {
  provider?: string;
  id?: string;
  baseUrl?: string;
  replies?: ModelReply[];
};

export type Spent = { input: number | null; output: number | null; cost: number | null };

// Остановка этапа, которую выбрасывает модель или её обёртка.
export class StageStop extends Error {
  code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

const scriptedTokens = new WeakMap<ModelResponse, Spent>();

export function spentOf(response: ModelResponse): Spent {
  const scripted = scriptedTokens.get(response);
  if (scripted) return scripted;
  const reported = [response.rawUsage?.cost, response.providerData?.usage?.cost];
  const cost = reported.find((value): value is number => typeof value === "number") ?? null;
  // Провайдер без учёта оставляет нули: настоящий вызов ноль токенов не тратит.
  const { inputTokens, outputTokens, totalTokens } = response.usage;
  return totalTokens > 0
    ? { input: inputTokens, output: outputTokens, cost }
    : { input: null, output: null, cost };
}

function scriptedModel(replies: ModelReply[]): Model {
  let turn = 0;
  return {
    async getResponse() {
      const reply = replies[Math.min(turn, replies.length - 1)];
      turn += 1;
      const calls = Array.isArray(reply?.calls) ? reply.calls : [];
      const count = (value: unknown) => (typeof value === "number" ? value : null);
      const tokens = {
        input: count(reply?.inputTokens),
        output: count(reply?.outputTokens),
        cost: null,
      };
      let response: ModelResponse;
      if (calls.length) {
        response = {
          usage: new Usage(),
          output: calls.map((call, index) => ({
            type: "function_call" as const,
            // Последний ответ скрипта повторяется, поэтому идентификатор вызова включает номер обращения.
            callId: `${call.id ?? "call"}:${turn}:${index}`,
            name: String(call.name),
            arguments:
              typeof call.arguments === "string"
                ? call.arguments
                : JSON.stringify(call.arguments ?? {}),
            status: "completed" as const,
          })),
        };
      } else if (reply?.report !== undefined && reply.report !== null) {
        const text = typeof reply.report === "string" ? reply.report : JSON.stringify(reply.report);
        response = {
          usage: new Usage(),
          output: [
            {
              type: "message" as const,
              role: "assistant" as const,
              status: "completed" as const,
              content: [{ type: "output_text" as const, text }],
            },
          ],
        };
      } else {
        throw new StageStop("EMPTY_MODEL_REPLY");
      }
      scriptedTokens.set(response, tokens);
      return response;
    },
    getStreamedResponse() {
      throw new Error("STREAMING_NOT_USED");
    },
  };
}

export async function createModel(
  config: unknown,
): Promise<{ model: Model; mode: "mock" | "live"; id: string }> {
  const settings: ModelConfig = isRecord(config) ? config : {};
  if (settings.provider === "scripted") {
    const replies = Array.isArray(settings.replies) ? settings.replies : [];
    return { model: scriptedModel(replies), mode: "mock", id: settings.id ?? "scripted" };
  }
  if (!settings.id) throw new CheckError("MODEL_ID_REQUIRED");
  if (settings.provider === "openai") {
    if (!process.env.OPENAI_API_KEY)
      throw new CheckError("MODEL_API_KEY_REQUIRED", "OPENAI_API_KEY");
    const provider = new OpenAIProvider({ apiKey: process.env.OPENAI_API_KEY });
    return { model: await provider.getModel(settings.id), mode: "live", id: settings.id };
  }
  if (settings.provider === "compatible") {
    if (!settings.baseUrl) throw new CheckError("MODEL_BASE_URL_REQUIRED");
    if (!process.env.MODEL_API_KEY) throw new CheckError("MODEL_API_KEY_REQUIRED", "MODEL_API_KEY");
    const provider = new OpenAIProvider({
      apiKey: process.env.MODEL_API_KEY,
      baseURL: settings.baseUrl,
      useResponses: false,
    });
    return { model: await provider.getModel(settings.id), mode: "live", id: settings.id };
  }
  throw new CheckError("MODEL_PROVIDER_UNKNOWN", String(settings.provider));
}
