import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SdkEvent } from "../src/incident.ts";
import { agentRoot } from "../src/workspace.ts";

const appDir = join(agentRoot, "vendor", "incident-lab");

export function appFiles(): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (folder: string) => {
    for (const name of readdirSync(join(appDir, folder))) {
      const path = folder ? `${folder}/${name}` : name;
      if (statSync(join(appDir, path)).isDirectory()) walk(path);
      else files[path] = readFileSync(join(appDir, path), "utf8");
    }
  };
  walk("");
  return files;
}

// Настоящий Git-репозиторий приложения: источник для подставного GitHub и для режима url.
export function appRepository(): { dir: string; sha: string } {
  const dir = mkdtempSync(join(tmpdir(), "incident-lab-repo-"));
  cpSync(appDir, dir, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
      {
        cwd: dir,
        encoding: "utf8",
      },
    ).trim();
  git("init", "--quiet", "--initial-branch=main");
  git("add", "--all");
  git("commit", "--quiet", "-m", "Initial commit");
  return { dir, sha: git("rev-parse", "HEAD") };
}

export const eventsText = readFileSync(join(agentRoot, "examples", "events.jsonl"), "utf8");

export function eventFor(route: string): SdkEvent {
  const lines = eventsText.split("\n").filter(Boolean);
  const events: SdkEvent[] = lines.map((line) => JSON.parse(line));
  return events.find((event) => event.tags?.route === route)!;
}

export const call = (name: string, args: unknown = {}) => ({
  calls: [{ id: name, name, arguments: args }],
});

export function report(incidentKey: string, refs: string[], extra: Record<string, unknown> = {}) {
  return {
    report: {
      incidentKey,
      title: "Поиск отправляет параметр query вместо q",
      facts: [{ claim: "Сервер требует параметр q, клиент передаёт query", refs }],
      hypotheses: [{ claim: "Других клиентов поиска нет", refs, check: "Найти вызовы searchUrl" }],
      questions: [],
      action: "Передавать параметр q из клиента",
      ...extra,
    },
  };
}
