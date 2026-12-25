import { isRecord } from "./config.ts";
import type { Evidence } from "./tools.ts";

export type Claim = { claim: string; refs: string[]; check?: string };

export type Report = {
  incidentKey: string;
  title: string;
  facts: Claim[];
  hypotheses: Claim[];
  questions: string[];
  action: string;
  decision?: "repair" | "needs_context";
};

type Rules = { incidentKey?: string; eventId?: string; requireSource: boolean };

export function parseReport(text: unknown): unknown {
  if (typeof text !== "string") return text;
  const body = text
    .trim()
    .replace(/^```(?:json)?\s*\n?/, "")
    .replace(/\n?```$/, "");
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

// Возвращает код первого нарушения в порядке контракта или null для принятого отчёта.
export function validateReport(report: unknown, evidence: Evidence[], rules: Rules): string | null {
  if (!isRecord(report)) return "INVALID_REPORT";
  const { incidentKey, title, facts, hypotheses, questions, action, decision } = report;
  const text = (value: unknown): value is string => typeof value === "string";
  if (!text(incidentKey) || !text(title) || !text(action)) return "INVALID_REPORT";
  if (!Array.isArray(facts) || !Array.isArray(hypotheses) || !Array.isArray(questions))
    return "INVALID_REPORT";
  if (rules.incidentKey !== undefined && incidentKey !== rules.incidentKey) return "INVALID_REPORT";
  if (!title.trim() || title.length > 200) return "INVALID_REPORT";
  if (decision !== undefined && decision !== "repair" && decision !== "needs_context")
    return "INVALID_REPORT";
  const claims = [...facts, ...hypotheses];
  if (!claims.every(isRecord) || !questions.every(text)) return "INVALID_REPORT";
  if (hypotheses.some((item) => !text(item.check) || !item.check.trim())) return "INVALID_REPORT";

  const known = new Set(evidence.map((item) => item.id));
  for (const item of claims) {
    if (!text(item.claim) || !item.claim.trim()) return "UNKNOWN_EVIDENCE";
    if (!Array.isArray(item.refs) || !item.refs.length) return "UNKNOWN_EVIDENCE";
    if (!item.refs.every((ref) => text(ref) && known.has(ref))) return "UNKNOWN_EVIDENCE";
  }
  const events = evidence.filter((item) => item.kind === "event").map((item) => item.id);
  const wanted = rules.eventId === undefined ? events : [`event:${rules.eventId}`];
  if (!facts.some((fact) => (fact.refs as string[]).some((ref) => wanted.includes(ref)))) {
    return "EVENT_EVIDENCE_REQUIRED";
  }
  if (rules.requireSource && !evidence.some((item) => item.kind === "source"))
    return "SOURCE_EVIDENCE_REQUIRED";
  return null;
}
