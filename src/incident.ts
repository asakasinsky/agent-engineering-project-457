import { hash, isRecord } from "./config.ts";

type Frame = { filename?: string; function?: string; lineno?: number; in_app?: boolean };
type ExceptionValue = { type?: string; value?: string; stacktrace?: { frames?: Frame[] } };

export type SdkEvent = {
  event_id: string;
  timestamp?: number | string;
  release?: string;
  environment?: string;
  tags?: Record<string, string>;
  exception?: { values?: ExceptionValue[] };
  [key: string]: unknown;
};

export type Incident = {
  key: string;
  route: string;
  type: string;
  message: string;
  events: SdkEvent[];
};

export const ROUTES = ["/api/search", "/api/cart", "/api/orders"];

const text = (value: unknown) => (typeof value === "string" ? value : "");

export function describeEvent(event: SdkEvent) {
  const values = Array.isArray(event.exception?.values)
    ? event.exception.values.filter(isRecord)
    : [];
  const exception = values.at(-1) as ExceptionValue | undefined;
  const stack = isRecord(exception?.stacktrace) ? exception.stacktrace.frames : undefined;
  const frames: Frame[] = Array.isArray(stack) ? stack.filter(isRecord) : [];
  // Кадры идут от внешнего вызова к месту исключения: бросивший код лежит в последнем кадре приложения.
  const frame = frames.findLast((item) => item.in_app) ?? frames.at(-1);
  const filename = text(frame?.filename);
  const marker = filename.lastIndexOf("/src/");
  return {
    route: text(isRecord(event.tags) ? event.tags.route : ""),
    type: text(exception?.type),
    message: text(exception?.value),
    file: marker >= 0 ? filename.slice(marker + 5) : filename.replace(/^src\//, ""),
    function: text(frame?.function) || "?",
  };
}

export function incidentKey(event: SdkEvent): string {
  const place = describeEvent(event);
  return hash([place.route, place.type, place.file, place.function], 24);
}

// Событие для инструментов и расследования: достаточно идентификатора.
export function isEvent(value: unknown): value is SdkEvent {
  return isRecord(value) && typeof value.event_id === "string" && value.event_id !== "";
}

// Запись журнала ошибок: идентификатор, исключение и стек правильной формы.
export function isSdkEvent(value: unknown): value is SdkEvent {
  if (!isEvent(value) || !isRecord(value.exception)) return false;
  if (value.tags !== undefined && !isRecord(value.tags)) return false;
  const values: unknown = value.exception.values;
  if (!Array.isArray(values) || !values.length) return false;
  return values.every((item) => {
    if (!isRecord(item)) return false;
    if (item.stacktrace === undefined) return true;
    const frames = isRecord(item.stacktrace) ? item.stacktrace.frames : null;
    if (frames === undefined) return true;
    const field = (frame: Record<string, unknown>, name: string) =>
      frame[name] === undefined || typeof frame[name] === "string";
    return (
      Array.isArray(frames) &&
      frames.every(
        (frame) => isRecord(frame) && field(frame, "filename") && field(frame, "function"),
      )
    );
  });
}

export function ingest(text: string, filters: { runId?: string; release?: string } = {}) {
  const incidents = new Map<string, Incident>();
  const seen = new Set<string>();
  const rejected: { line: number; error: string }[] = [];
  text.split("\n").forEach((line, index) => {
    if (!line.trim()) return;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch (error) {
      rejected.push({ line: index + 1, error: `INVALID_JSON: ${(error as Error).message}` });
      return;
    }
    if (!isSdkEvent(event)) {
      rejected.push({
        line: index + 1,
        error: "INVALID_EVENT: event_id and exception.values are required",
      });
      return;
    }
    if (filters.runId !== undefined && event.tags?.run_id !== filters.runId) return;
    if (filters.release !== undefined && event.release !== filters.release) return;
    if (seen.has(event.event_id)) return;
    seen.add(event.event_id);
    const key = incidentKey(event);
    const place = describeEvent(event);
    const incident = incidents.get(key) ?? {
      key,
      route: place.route,
      type: place.type,
      message: place.message,
      events: [],
    };
    incident.events.push(event);
    incidents.set(key, incident);
  });
  return { incidents: [...incidents.values()], rejected };
}
