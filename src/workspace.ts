import {
  appendFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
} from "node:fs/promises";
import { writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CheckError, isRecord } from "./config.ts";
import { cleanEnv, must } from "./proc.ts";

export type Repository = { url?: string; ref?: string; files?: Record<string, string> };

export type Workspace = {
  root: string;
  dir: string;
  home: string;
  env: Record<string, string>;
  baseSha: string;
  baseTests: Set<string>;
  depsReady: boolean;
};

export const agentRoot = fileURLToPath(new URL("..", import.meta.url));

const READ_DIRS = ["src", "public", "tests"];
const READ_FILES = ["README.md", "Makefile", "package.json", "tsconfig.json"];
const PROTECTED = new Set(["src/telemetry.ts"]);
export const CHANGE_DIRS = ["src", "public", "tests"];

function segments(path: unknown): string[] | null {
  if (typeof path !== "string" || !path || path.includes("\0") || path.includes("\\")) return null;
  if (path.startsWith("/")) return null;
  const parts = path.split("/");
  const denied = (part: string) =>
    !part ||
    part === "." ||
    part === ".." ||
    part === ".git" ||
    part === "node_modules" ||
    /^\.env(\.|$)/.test(part);
  return parts.some(denied) ? null : parts;
}

function readable(parts: string[]) {
  return parts.length === 1 ? READ_FILES.includes(parts[0]) : READ_DIRS.includes(parts[0]);
}

// Файловая система macOS не различает регистр: имена сравниваются в одном регистре.
const fold = (path: string) => path.normalize("NFC").toLowerCase();

function isProtected(workspace: Workspace, path: string) {
  return PROTECTED.has(fold(path)) || workspace.baseTests.has(fold(path));
}

export function git(workspace: Workspace, args: string[], input?: string) {
  return must("git", args, { cwd: workspace.dir, env: workspace.env, input, timeoutMs: 120_000 });
}

function checkUrl(url: string): string {
  // Транспорт вида ext:: исполняет команду, ведущий дефис читается как ключ git.
  if (url.startsWith("-") || url.includes("::")) throw new CheckError("REPOSITORY_URL_DENIED");
  // Адрес с логином или токеном не принимается: адрес попадает в журнал и файл состояния.
  if (/^https?:\/\/[^/]*@/.test(url)) throw new CheckError("REPOSITORY_URL_DENIED");
  if (/^(https?|ssh|file):\/\//.test(url) || /^[\w.-]+@[\w.-]+:/.test(url)) return url;
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) throw new CheckError("REPOSITORY_URL_DENIED");
  return resolve(url);
}

export async function createWorkspace(
  repository: Repository,
  signal?: AbortSignal,
): Promise<Workspace> {
  const base = resolve(process.env.WORK_DIR ?? join(agentRoot, "var", "work"));
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, "run-"));
  const workspace: Workspace = {
    root,
    dir: join(root, "app"),
    home: join(root, "home"),
    env: {},
    baseSha: "",
    baseTests: new Set(),
    depsReady: false,
  };
  workspace.env = cleanEnv(workspace.home, {
    GIT_AUTHOR_NAME: "Incident Agent",
    GIT_AUTHOR_EMAIL: "agent@example.invalid",
    GIT_COMMITTER_NAME: "Incident Agent",
    GIT_COMMITTER_EMAIL: "agent@example.invalid",
  });
  try {
    await mkdir(workspace.home);
    if (isRecord(repository?.files)) {
      await mkdir(workspace.dir);
      for (const [path, content] of Object.entries(repository.files)) {
        const parts = segments(path);
        if (!parts || typeof content !== "string") throw new CheckError("PATH_DENIED", path);
        const target = join(workspace.dir, ...parts);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, content);
      }
      await git(workspace, ["init", "--quiet", "--initial-branch=main"]);
      await git(workspace, ["add", "--all"]);
      // Постоянная дата делает SHA исходного коммита одинаковым для одинакового набора файлов.
      const date = "2000-01-01T00:00:00Z";
      await must("git", ["commit", "--quiet", "--allow-empty", "-m", "Application snapshot"], {
        cwd: workspace.dir,
        env: { ...workspace.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
      });
    } else if (typeof repository?.url === "string" && repository.url) {
      const url = checkUrl(repository.url);
      const clone = ["clone", "--quiet", "--no-hardlinks", "--", url, workspace.dir];
      await must("git", clone, { cwd: root, env: workspace.env, signal, timeoutMs: 300_000 }).catch(
        (error: Error) => {
          throw new CheckError("REPOSITORY_CLONE_FAILED", error.message);
        },
      );
      if (repository.ref) {
        if (!/^[\w./-]+$/.test(repository.ref) || repository.ref.startsWith("-")) {
          throw new CheckError("SOURCE_REF_NOT_FOUND", repository.ref);
        }
        await git(workspace, ["checkout", "--quiet", "--detach", repository.ref]).catch(
          (error: Error) => {
            throw new CheckError("SOURCE_REF_NOT_FOUND", error.message);
          },
        );
      }
    } else {
      throw new CheckError("REPOSITORY_REQUIRED");
    }
    workspace.baseSha = await git(workspace, ["rev-parse", "HEAD"]);
    await appendFile(join(workspace.dir, ".git", "info", "exclude"), "node_modules/\nvar/\n");
    const tests = await git(workspace, [
      "ls-tree",
      "-r",
      "-z",
      "--name-only",
      "HEAD",
      "--",
      "tests",
    ]);
    workspace.baseTests = new Set(tests.split("\0").filter(Boolean).map(fold));
    return workspace;
  } catch (error) {
    await disposeWorkspace(workspace);
    throw error;
  }
}

export async function disposeWorkspace(workspace: Workspace) {
  await rm(workspace.root, { recursive: true, force: true, maxRetries: 3 });
}

export async function resolveRead(workspace: Workspace, path: unknown): Promise<string | null> {
  const parts = segments(path);
  if (!parts || !readable(parts)) return null;
  const target = await realpath(join(workspace.dir, ...parts));
  // Ссылка внутри разрешённого каталога может вести наружу: права проверяются по настоящему пути.
  const inside = relative(await realpath(workspace.dir), target);
  const real =
    inside.startsWith("..") || isAbsolute(inside) ? null : segments(inside.split("\\").join("/"));
  return real && readable(real) ? target : null;
}

export async function resolveWrite(workspace: Workspace, path: unknown): Promise<string | null> {
  const parts = segments(path);
  if (!parts || parts.length < 2 || !CHANGE_DIRS.includes(parts[0])) return null;
  if (isProtected(workspace, parts.join("/"))) return null;
  let current = workspace.dir;
  for (const part of parts) {
    current = join(current, part);
    const info = await lstat(current).catch(() => null);
    if (!info) break;
    if (info.isSymbolicLink()) return null;
  }
  return join(workspace.dir, ...parts);
}

export async function listFiles(workspace: Workspace): Promise<string[]> {
  const found: string[] = [];
  const walk = async (folder: string) => {
    const entries = await readdir(join(workspace.dir, folder), { withFileTypes: true }).catch(
      () => [],
    );
    for (const entry of entries) {
      const path = `${folder}/${entry.name}`;
      if (!segments(path)) continue;
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) found.push(path);
    }
  };
  for (const folder of READ_DIRS) await walk(folder);
  for (const file of READ_FILES) {
    const info = await lstat(join(workspace.dir, file)).catch(() => null);
    if (info?.isFile()) found.push(file);
  }
  return found.sort();
}

export async function changedPaths(workspace: Workspace): Promise<string[]> {
  const scope = ["--", ...CHANGE_DIRS];
  const tracked = await git(workspace, [
    "diff",
    "--name-only",
    "-z",
    "--no-renames",
    workspace.baseSha,
    ...scope,
  ]);
  // Без --exclude-standard: новый файл под .gitignore тоже входит в изменение.
  const untracked = await git(workspace, ["ls-files", "--others", "-z", ...scope]);
  return [...new Set(`${tracked}\0${untracked}`.split("\0").filter(Boolean))].sort();
}

// Изменения, которые write_file не разрешил бы: их мог внести только исполненный код кандидата.
export async function deniedChanges(workspace: Workspace): Promise<string[]> {
  const paths = await changedPaths(workspace);
  return paths.filter((path) => !segments(path) || isProtected(workspace, path));
}

export async function changedFiles(workspace: Workspace): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const path of await changedPaths(workspace)) {
    const content = await readFile(join(workspace.dir, path), "utf8").catch(() => null);
    if (content !== null) files[path] = content;
  }
  return files;
}
