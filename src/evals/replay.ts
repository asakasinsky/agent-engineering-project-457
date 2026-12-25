import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { prepareApp } from "../app.ts";
import { isRecord } from "../config.ts";
import { run as execute, start } from "../proc.ts";
import { createWorkspace, disposeWorkspace, type Repository } from "../workspace.ts";

export type Probe = {
  name: string;
  request: { search?: string; path?: string; body?: unknown };
  expect: { status: number; productIds?: number[]; json?: unknown };
};

export type Replay = {
  passed: boolean;
  checks: { name: string; status: number; passed: boolean }[];
  error?: string;
};

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        isRecord(address) ? done(Number(address.port)) : fail(new Error("NO_PORT")),
      );
    });
  });
}

// Объект сравнивается по перечисленным полям, массив по наличию каждого ожидаемого элемента.
function contains(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(expected))
    return (
      Array.isArray(actual) && expected.every((item) => actual.some((own) => contains(own, item)))
    );
  if (!isRecord(expected)) return isDeepStrictEqual(actual, expected);
  return (
    isRecord(actual) &&
    Object.entries(expected).every(([key, value]) => contains(actual[key], value))
  );
}

function deletedPaths(patch: unknown): string[] {
  if (typeof patch !== "string") return [];
  const found = patch.matchAll(/^diff --git a\/(\S+) b\/\S+\ndeleted file mode/gm);
  return [...found].map((match) => match[1]);
}

// Накладывает изменённые файлы кандидата на чистую копию исходной версии, запускает приложение
// с пустой базой и сверяет ответы с ожиданиями из разметки. Функцию verifyApp агента не зовёт.
export async function replay(
  run: Record<string, unknown>,
  probes: Probe[],
  source: Repository,
  candidate = true,
): Promise<Replay> {
  const checks: Replay["checks"] = [];
  let workspace;
  try {
    workspace = await createWorkspace(source);
  } catch (error) {
    return { passed: false, checks, error: String((error as Error).message).slice(0, 300) };
  }
  try {
    if (candidate) {
      if (workspace.baseSha !== run.baseSha)
        return { passed: false, checks, error: "BASE_MISMATCH" };
      for (const path of deletedPaths(run.patch))
        await rm(join(workspace.dir, path), { force: true });
      const changed = isRecord(run.changedFiles) ? run.changedFiles : {};
      for (const [path, content] of Object.entries(changed)) {
        const target = join(workspace.dir, path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, String(content));
      }
    }
    await prepareApp(workspace);
    const port = await freePort();
    const runId = `replay-${randomUUID().slice(0, 8)}`;
    const env = {
      ...workspace.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      DATA_DIR: await mkdtemp(join(workspace.root, "replay-data-")),
      RELEASE: runId,
      RUN_ID: runId,
    };
    const options = { cwd: workspace.dir, env, timeoutMs: 120_000 };
    const origin = `http://127.0.0.1:${port}`;
    const terms = probes.flatMap((probe) => probe.request.search ?? []);
    const script =
      "const { searchUrl } = await import(process.argv[1]);" +
      "process.stdout.write(JSON.stringify(JSON.parse(process.argv[2]).map((term) => String(searchUrl(term)))));";
    const client = pathToFileURL(join(workspace.dir, "public", "api.js")).href;
    const built = terms.length
      ? await execute(
          process.execPath,
          ["--input-type=module", "-e", script, "--", client, JSON.stringify(terms)],
          { ...options, timeoutMs: 10_000 },
        )
      : null;
    const urls: string[] = built?.code === 0 ? JSON.parse(built.output) : [];
    const server = start(process.execPath, ["src/server.ts"], options);
    try {
      const ready = Date.now() + 20_000;
      let healthy = false;
      while (!healthy && Date.now() < ready) {
        healthy = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(1000) })
          .then((response) => response.json())
          .then(
            (body: any) => body?.runId === runId,
            () => false,
          );
        if (!healthy) await new Promise((wake) => setTimeout(wake, 100));
      }
      for (const probe of probes) {
        let status = 0;
        let passed = false;
        try {
          const { search, path, body } = probe.request;
          const target = search === undefined ? path : urls[terms.indexOf(search)];
          const url = new URL(target ?? "", origin);
          if (target === undefined || url.origin !== origin) throw new Error("URL_DENIED");
          const response = await fetch(url, {
            method: body === undefined ? "GET" : "POST",
            headers: body === undefined ? {} : { "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: AbortSignal.timeout(10_000),
          });
          status = response.status;
          const data: any = await response.json().catch(() => null);
          const { productIds, json } = probe.expect;
          const ids = Array.isArray(data?.products)
            ? data.products.map((item: any) => item?.id)
            : null;
          passed =
            status === probe.expect.status &&
            (productIds === undefined || isDeepStrictEqual(ids, productIds)) &&
            (json === undefined || contains(data, json));
        } catch {
          passed = false;
        }
        checks.push({ name: probe.name, status, passed });
      }
    } finally {
      server.stop();
      await server.done;
    }
    return { passed: checks.length > 0 && checks.every((check) => check.passed), checks };
  } catch (error) {
    return { passed: false, checks, error: String((error as Error).message).slice(0, 300) };
  } finally {
    await disposeWorkspace(workspace);
  }
}
