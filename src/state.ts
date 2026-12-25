import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { isRecord } from "./config.ts";
import type { Publication } from "./github.ts";

export type Identity = { repository: string; incidentKey: string; release: string };

export type State = Identity & {
  stage: string;
  stop?: string;
  baseSha?: string;
  updatedAt: string;
  publication?: Publication;
};

export async function loadState(path: string): Promise<State | null> {
  const text = await readFile(resolve(path), "utf8").catch(() => null);
  if (text === null) return null;
  const state: unknown = JSON.parse(text);
  return isRecord(state) ? (state as State) : null;
}

export function sameIdentity(state: State, identity: Identity): boolean {
  return (
    state.repository === identity.repository &&
    state.incidentKey === identity.incidentKey &&
    state.release === identity.release
  );
}

// Запись идёт через временный файл: читатель видит прежнее или новое состояние целиком.
export async function saveState(path: string, state: State) {
  const target = resolve(path);
  await mkdir(dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`);
  await rename(temporary, target);
}
