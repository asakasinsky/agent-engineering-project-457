import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { CheckError, isRecord, type Config } from "./config.ts";
import { ROUTES, type SdkEvent } from "./incident.ts";
import { run, start } from "./proc.ts";
import { agentRoot, changedFiles, git, type Workspace } from "./workspace.ts";

export type Checks = { passed: boolean; output: string };
export type Regression = {
  failedOnBase: boolean;
  failedTests: number;
  runtimeErrors: number;
  output: string;
};
export type Verification = {
  passed: boolean;
  targetPassed: boolean;
  controlsPassed: boolean;
  release: string;
  runId: string;
  errors: number;
  successes: number;
  checks: { name: string; status: number; passed: boolean }[];
};

type AppContext = {
  workspace: Workspace;
  event: SdkEvent;
  config: Config;
  signal?: AbortSignal;
  deadline?: number;
};

const IMPORT_SIGNS = [
  "ERR_MODULE_NOT_FOUND",
  "MODULE_NOT_FOUND",
  "Cannot find module",
  "Failed to resolve import",
  "does not provide an export",
  "Transform failed",
];
const SEARCH_TERMS = ["Книга", "бЛоКнОт", "not-a-product-739"];

function clip(text: string, bytes: number): string {
  const buffer = Buffer.from(stripVTControlCharacters(text));
  if (buffer.length <= bytes) return buffer.toString();
  const head = Math.floor(bytes * 0.4);
  return `${buffer.subarray(0, head)}\n[...]\n${buffer.subarray(buffer.length - (bytes - head))}`;
}

function timeLeft(context: { deadline?: number }, limit: number): number {
  return context.deadline ? Math.max(1000, Math.min(limit, context.deadline - Date.now())) : limit;
}

export async function prepareApp(workspace: Workspace, signal?: AbortSignal) {
  if (workspace.depsReady) return;
  const store = resolve(process.env.APP_PNPM_STORE ?? join(agentRoot, "var", "pnpm-store"));
  const args = ["install", "--frozen-lockfile", "--ignore-scripts", "--store-dir", store];
  const options = { cwd: workspace.dir, env: workspace.env, signal, timeoutMs: 300_000 };
  // Сверка lock-файла с реестром требует сети. Пакеты из хранилища её уже прошли и ставятся
  // без сети, нехватка пакета ведёт к обычной установке со сверкой.
  let result = await run("pnpm", [...args, "--offline", "--trust-lockfile"], options);
  if (result.code !== 0 && !signal?.aborted)
    result = await run("pnpm", [...args, "--prefer-offline"], options);
  if (result.code !== 0)
    throw new CheckError("APPLICATION_SETUP_FAILED", clip(result.output, 2000));
  workspace.depsReady = true;
}

export async function formatChanged(context: AppContext) {
  const { workspace } = context;
  const paths = Object.keys(await changedFiles(workspace)).filter((path) =>
    /\.[cm]?[jt]sx?$/.test(path),
  );
  if (!paths.length) return;
  const options = {
    cwd: workspace.dir,
    env: workspace.env,
    signal: context.signal,
    timeoutMs: 60_000,
  };
  await run("pnpm", ["exec", "oxfmt", ...paths], options);
}

export async function runTarget(context: AppContext, target: string): Promise<Checks> {
  const { workspace } = context;
  const options = { cwd: workspace.dir, env: workspace.env, signal: context.signal };
  const result = await run("make", [target], { ...options, timeoutMs: timeLeft(context, 300_000) });
  const limit = Math.max(500, Math.floor(context.config.outputBytes / 2));
  if (result.code === 0) return { passed: true, output: `make ${target}: ok` };
  const reason = result.timedOut ? "timed out" : `exit code ${result.code}`;
  return { passed: false, output: clip(`make ${target}: ${reason}\n${result.output}`, limit) };
}

export async function runChecks(context: AppContext): Promise<Checks> {
  await prepareApp(context.workspace, context.signal);
  await formatChanged(context);
  const outputs: string[] = [];
  for (const target of ["test", "lint"]) {
    const result = await runTarget(context, target);
    if (!result.passed) return result;
    outputs.push(result.output);
  }
  return { passed: true, output: outputs.join("\n") };
}

export async function regressionOnBase(context: AppContext): Promise<Regression> {
  const { workspace } = context;
  const candidate = await changedFiles(workspace);
  const tests = Object.keys(candidate).filter((path) => path.startsWith("tests/"));
  const sources = Object.keys(candidate).filter((path) => !path.startsWith("tests/"));
  const report = join(workspace.root, `vitest-${randomUUID()}.json`);
  const options = { cwd: workspace.dir, env: workspace.env, signal: context.signal };
  try {
    for (const path of sources) {
      const known = await run("git", ["cat-file", "-e", `${workspace.baseSha}:${path}`], options);
      if (known.code === 0)
        await git(workspace, ["checkout", "--quiet", workspace.baseSha, "--", path]);
      else await rm(join(workspace.dir, path), { force: true });
    }
    const args = ["exec", "vitest", "run", ...tests, "--reporter=json", `--outputFile=${report}`];
    const result = await run("pnpm", args, { ...options, timeoutMs: timeLeft(context, 300_000) });
    const data: unknown = await readFile(report, "utf8").then(JSON.parse, () => null);
    const suites =
      isRecord(data) && Array.isArray(data.testResults) ? (data.testResults as unknown[]) : [];
    const failures: string[] = [];
    const messages: string[] = [];
    let brokenSuites = 0;
    for (const suite of suites.filter(isRecord)) {
      const assertions = Array.isArray(suite.assertionResults)
        ? suite.assertionResults.filter(isRecord)
        : [];
      if (typeof suite.message === "string") messages.push(suite.message);
      if (suite.status === "failed" && !assertions.length) brokenSuites += 1;
      for (const assertion of assertions.filter((item) => item.status === "failed")) {
        const texts = Array.isArray(assertion.failureMessages)
          ? assertion.failureMessages.map(String)
          : [];
        messages.push(...texts);
        failures.push(`${String(assertion.fullName ?? assertion.title)}\n${texts.join("\n")}`);
      }
    }
    const counted = isRecord(data) ? Number(data.numRuntimeErrorTestSuites ?? 0) : 0;
    const runtimeErrors = Math.max(counted, brokenSuites);
    const importError = messages.some((message) =>
      IMPORT_SIGNS.some((sign) => message.includes(sign)),
    );
    const failedOnBase =
      result.code !== 0 && failures.length > 0 && runtimeErrors === 0 && !importError;
    const limit = Math.max(500, Math.floor(context.config.outputBytes / 2));
    const output =
      failures.length || messages.length ? [...failures, ...messages].join("\n") : result.output;
    return {
      failedOnBase,
      failedTests: failures.length,
      runtimeErrors,
      output: clip(output, limit),
    };
  } finally {
    for (const path of sources) {
      await mkdir(dirname(join(workspace.dir, path)), { recursive: true });
      await writeFile(join(workspace.dir, path), candidate[path]);
    }
    await rm(report, { force: true });
  }
}

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        isRecord(address) ? done(address.port as number) : fail(new Error("NO_PORT")),
      );
    });
  });
}

// Код кандидата исполняется отдельным процессом с очищенным окружением.
async function searchUrls(context: AppContext): Promise<string[]> {
  const { workspace } = context;
  const script =
    "const { searchUrl } = await import(process.argv[1]);" +
    "process.stdout.write(JSON.stringify(JSON.parse(process.argv[2]).map((term) => String(searchUrl(term)))));";
  const module = pathToFileURL(join(workspace.dir, "public", "api.js")).href;
  const args = ["--input-type=module", "-e", script, "--", module, JSON.stringify(SEARCH_TERMS)];
  const options = {
    cwd: workspace.dir,
    env: workspace.env,
    signal: context.signal,
    timeoutMs: 10_000,
  };
  const result = await run(process.execPath, args, options);
  const urls: unknown = result.code === 0 ? JSON.parse(result.output) : null;
  return Array.isArray(urls) ? urls.map(String) : [];
}

export async function verifyApp(context: AppContext): Promise<Verification> {
  const { workspace, event } = context;
  const route = event.tags?.route ?? "";
  if (!ROUTES.includes(route)) throw new CheckError("UNSUPPORTED_ROUTE", route);
  await prepareApp(workspace, context.signal);
  const release = await git(workspace, ["rev-parse", "HEAD"]);
  const runId = `verify-${randomUUID().slice(0, 8)}`;
  const urls = route === "/api/search" ? await searchUrls(context).catch(() => []) : [];
  const port = await freePort();
  const dataDir = await mkdtemp(join(workspace.root, "data-"));
  const env = {
    ...workspace.env,
    HOST: "127.0.0.1",
    PORT: String(port),
    DATA_DIR: dataDir,
    RELEASE: release,
    RUN_ID: runId,
  };
  const limit = timeLeft(context, 120_000);
  const server = start(process.execPath, ["src/server.ts"], {
    cwd: workspace.dir,
    env,
    signal: context.signal,
    timeoutMs: limit,
  });
  const origin = `http://127.0.0.1:${port}`;
  const checks: Verification["checks"] = [];
  const request = async (
    name: string,
    path: string | undefined,
    expect: (body: any) => boolean,
    json?: unknown,
  ) => {
    let status = 0;
    let passed = false;
    try {
      const url = new URL(path ?? "", origin);
      if (path === undefined || url.origin !== origin) throw new Error("URL_DENIED");
      const response = await fetch(url, {
        method: json === undefined ? "GET" : "POST",
        headers: {
          "x-run-id": runId,
          ...(json === undefined ? {} : { "content-type": "application/json" }),
        },
        body: json === undefined ? undefined : JSON.stringify(json),
        signal: AbortSignal.timeout(10_000),
      });
      status = response.status;
      const body: unknown = await response.json().catch(() => null);
      passed = response.ok && expect(body) === true;
      return body;
    } catch {
      return null;
    } finally {
      checks.push({ name, status, passed });
    }
  };
  try {
    const ready = Date.now() + Math.min(20_000, limit);
    let healthy = false;
    let exited = false;
    void server.done.then(() => (exited = true));
    while (!healthy && !exited && Date.now() < ready) {
      // Ответ сверяется с запуском: порт мог занять посторонний процесс.
      healthy = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(1000) })
        .then((response) => response.json())
        .then(
          (body: any) => body?.release === release && body?.runId === runId,
          () => false,
        );
      if (!healthy) await new Promise((wake) => setTimeout(wake, 100));
    }
    const catalog: any = await request(
      "control:catalog",
      "/api/products",
      (body) => body?.products?.length === 3,
    );
    const products: { id: number; name: string; price: number }[] = Array.isArray(catalog?.products)
      ? catalog.products
      : [];
    const first = products[0];
    const oneLine = (body: any) => body?.total === first?.price && body?.lines?.length === 1;
    await request("control:cart", "/api/cart", oneLine);
    const order = (quantity: number) => ({ items: [{ productId: first?.id, quantity }] });
    const discounted = (body: any) =>
      first !== undefined && body?.total === Math.round(first.price * 0.9);
    await request("control:coupon", "/api/orders", discounted, { ...order(1), coupon: "WELCOME" });
    for (let index = 0; index < 3; index++) {
      if (route === "/api/search") {
        const term = SEARCH_TERMS[index].toLowerCase();
        const expected = products
          .filter((item) => item.name.toLowerCase().includes(term))
          .map((item) => item.id);
        await request(`target:search:${index}`, urls[index], (body) => {
          const found = Array.isArray(body?.products)
            ? body.products.map((item: any) => item?.id)
            : null;
          return products.length > 0 && JSON.stringify(found) === JSON.stringify(expected);
        });
      } else if (route === "/api/cart") {
        const saved = (body: any) => oneLine(body) && body.lines[0].productId === first?.id;
        await request(`target:cart:${index}`, "/api/cart?saved=1", saved);
      } else {
        const quantity = index + 1;
        const paid = (body: any) =>
          first !== undefined &&
          body?.total === first.price * quantity &&
          Number.isInteger(body?.id);
        await request(`target:order:${quantity}`, "/api/orders", paid, order(quantity));
      }
    }
  } finally {
    server.stop();
    await server.done;
    await rm(dataDir, { recursive: true, force: true });
  }
  const targets = checks.filter((check) => check.name.startsWith("target:"));
  const controls = checks.filter((check) => check.name.startsWith("control:"));
  const successes = targets.filter((check) => check.passed).length;
  return {
    passed: checks.every((check) => check.passed),
    targetPassed: targets.length === 3 && successes === 3,
    controlsPassed: controls.every((check) => check.passed),
    release,
    runId,
    errors: targets.length - successes,
    successes,
    checks,
  };
}
