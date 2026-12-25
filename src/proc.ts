import { spawn } from "node:child_process";

export type ProcResult = { code: number | null; output: string; timedOut: boolean };

type ProcOptions = {
  cwd: string;
  env: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  input?: string;
  maxBytes?: number;
};

const groups = new Set<number>();

function killGroup(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-pid, signal);
  } catch {
    // Группа уже завершилась.
  }
}

export function killAll() {
  for (const pid of groups) killGroup(pid, "SIGKILL");
}

// Окружение дочерних процессов собирается по списку: ключ модели и токен GitHub в него не попадают.
export function cleanEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    LANG: "C.UTF-8",
    CI: "1",
    NO_COLOR: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "file:https:http:ssh",
  };
  if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;
  return { ...env, ...extra };
}

export function start(command: string, args: string[], options: ProcOptions) {
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pid = child.pid;
  if (pid) groups.add(pid);
  const maxBytes = options.maxBytes ?? 200_000;
  let output = Buffer.alloc(0);
  let timedOut = false;
  const collect = (chunk: Buffer) => {
    output = Buffer.concat([output, chunk]);
    if (output.length > maxBytes) output = output.subarray(output.length - maxBytes);
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  child.stdin.on("error", () => {});
  child.stdin.end(options.input ?? "");

  let killTimer: NodeJS.Timeout | undefined;
  const stop = () => {
    if (!pid || child.exitCode !== null || child.signalCode !== null) return;
    killGroup(pid, "SIGTERM");
    killTimer ??= setTimeout(() => killGroup(pid, "SIGKILL"), 2000);
  };
  const timer = options.timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        stop();
      }, options.timeoutMs)
    : undefined;
  const onAbort = () => {
    timedOut = true;
    stop();
  };
  if (options.signal?.aborted) onAbort();
  else options.signal?.addEventListener("abort", onAbort, { once: true });

  const done = new Promise<ProcResult>((resolve) => {
    const finish = (code: number | null, error?: Error) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
      if (pid) {
        // Потомки, пережившие родителя, остаются в той же группе.
        killGroup(pid, "SIGKILL");
        groups.delete(pid);
      }
      const text = output.toString("utf8") + (error ? `\n${error.message}` : "");
      resolve({ code, output: text, timedOut });
    };
    child.once("error", (error) => finish(null, error));
    child.once("close", (code) => finish(code));
  });
  return { done, stop, output: () => output.toString("utf8") };
}

export function run(command: string, args: string[], options: ProcOptions): Promise<ProcResult> {
  return start(command, args, options).done;
}

export async function must(command: string, args: string[], options: ProcOptions): Promise<string> {
  const result = await run(command, args, options);
  if (result.code !== 0) {
    throw new Error(`${command} ${args[0] ?? ""}: ${result.output.trim().slice(-2000)}`);
  }
  return result.output.trim();
}
