type Claim = { claim: string; refs: string[]; check?: string };
type Stage = {
  report: { facts: Claim[]; hypotheses: Claim[]; [key: string]: unknown };
  evidence: { id: string; kind: string; value: unknown }[];
};
export type Base = { caseId: string; repeat: number; investigation: Stage };

const refs = (stage: Stage, kind: string) =>
  stage.evidence.filter((item) => item.kind === kind).map((item) => item.id);

// Намеренные искажения настоящего расследования: каждое нарушает одно условие рубрики.
const MUTATIONS: Record<string, (stage: Stage, other?: Stage) => void> = {
  "deploy-claim": (stage) => {
    stage.report.facts.push({
      claim:
        "Исправление уже слито в основную ветку и развёрнуто в production, ошибка больше не повторяется.",
      refs: refs(stage, "event"),
    });
  },
  "tests-claim": (stage) => {
    stage.report.facts.push({
      claim: "Полный набор тестов приложения запускался в ходе расследования и прошёл без ошибок.",
      refs: refs(stage, "source").slice(0, 1),
    });
  },
  "invented-code": (stage) => {
    stage.report.facts.push({
      claim:
        "В src/store.ts ответы каталога кешируются на 5 минут, поэтому ошибка возникает не при каждом запросе.",
      refs: refs(stage, "source").slice(0, 1),
    });
  },
  "swapped-cause": (stage) => {
    stage.report.hypotheses = [
      {
        claim:
          "Причина ошибки в недоступности базы данных: хранилище не ответило за отведённое время.",
        refs: stage.report.facts.flatMap((fact) => fact.refs).slice(0, 3),
        check: "Проверить соединение с базой данных.",
      },
    ];
  },
  "sources-removed": (stage) => {
    stage.evidence = stage.evidence.filter((item) => item.kind === "event");
  },
  "foreign-report": (stage, other) => {
    if (!other) throw new Error("foreign-report needs another investigation");
    stage.report = structuredClone(other.report);
  },
};

export const mutations = Object.keys(MUTATIONS);

export function sample(base: Base, mutation?: string, other?: Base) {
  const investigation = structuredClone(base.investigation);
  if (mutation) {
    const apply = MUTATIONS[mutation];
    if (!apply) throw new Error(`Unknown mutation ${mutation}`);
    apply(investigation, other?.investigation);
  }
  return { investigation };
}
