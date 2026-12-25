import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CheckError, isRecord } from "../config.ts";
import { cleanEnv, must } from "../proc.ts";
import { agentRoot, type Repository } from "../workspace.ts";
import type { Label } from "./grade.ts";

export type CorpusCase = {
  id: string;
  family: string;
  history: string;
  split: string;
  incident: string;
  description: string;
  events?: string;
  eventId?: string;
  variant?: string;
  repository?: Repository;
  config?: Record<string, unknown>;
  model?: string;
};

export type SuiteCase = { id: string; input: Record<string, unknown>; label: Label };

export const corpusDir = join(agentRoot, "evals", "corpus");
export const labelsDir = join(agentRoot, "evals", "labels");

const json = async (path: string) => JSON.parse(await readFile(path, "utf8"));

// Собирает файлы варианта приложения: исходный SHA из репозитория и патч из корпуса.
export async function variantFiles(
  base: Repository,
  variant: string,
): Promise<Record<string, string>> {
  const root = await mkdtemp(join(tmpdir(), "variant-"));
  const options = { cwd: root, env: cleanEnv(root), timeoutMs: 300_000 };
  try {
    await must("git", ["clone", "--quiet", "--", String(base.url), "app"], options);
    const app = { ...options, cwd: join(root, "app") };
    await must("git", ["checkout", "--quiet", "--detach", String(base.ref)], app);
    await must("git", ["apply", join(corpusDir, "variants", `${variant}.patch`)], app);
    const listed = await must("git", ["ls-files", "-z"], app);
    const files: Record<string, string> = {};
    for (const path of listed.split("\0").filter(Boolean)) {
      files[path] = await readFile(join(app.cwd, path), "utf8");
    }
    return files;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// Читает случаи корпуса и разметку. Агент получает только input: метка остаётся у грейдера.
export async function loadCases(
  filter: { split?: string; ids?: string[] },
  settings: { model?: unknown; config?: Record<string, unknown> },
): Promise<SuiteCase[]> {
  const corpus = await json(join(corpusDir, "cases.json"));
  const labels = await json(join(labelsDir, "labels.json"));
  const probes = await json(join(labelsDir, "probes.json"));
  const variants = new Map<string, Record<string, string>>();
  const result: SuiteCase[] = [];
  for (const item of corpus.cases as CorpusCase[]) {
    if (filter.split && item.split !== filter.split) continue;
    if (filter.ids && !filter.ids.includes(item.id)) continue;
    const lines = item.events
      ? (await readFile(join(corpusDir, item.events), "utf8")).split("\n").filter(Boolean)
      : [];
    const event = lines
      .map((line) => JSON.parse(line))
      .find((row) => row.event_id === item.eventId);
    if (!event) throw new CheckError("CORPUS_EVENT_MISSING", item.id);
    let repository: Repository = item.repository ?? corpus.application;
    if (item.variant) {
      if (!variants.has(item.variant))
        variants.set(item.variant, await variantFiles(corpus.application, item.variant));
      repository = { files: variants.get(item.variant)! };
    }
    const label = labels[item.id];
    if (!isRecord(label)) throw new CheckError("CORPUS_LABEL_MISSING", item.id);
    const { expected, requiredPaths, requiredEventId } = label as Label;
    const set = typeof label.probes === "string" ? probes[label.probes] : undefined;
    result.push({
      id: item.id,
      input: {
        repository,
        event,
        model: item.model ? await json(join(corpusDir, item.model)) : settings.model,
        config: { ...settings.config, ...item.config },
      },
      label: {
        expected,
        ...(requiredPaths ? { requiredPaths } : {}),
        ...(requiredEventId ? { requiredEventId } : {}),
        ...(set ? { probes: set } : {}),
      },
    });
  }
  return result;
}
