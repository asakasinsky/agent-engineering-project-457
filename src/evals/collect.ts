import { copyFile, mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { prepareApp } from "../app.ts";
import { run } from "../proc.ts";
import { createWorkspace, disposeWorkspace } from "../workspace.ts";
import { corpusDir, variantFiles } from "./corpus.ts";

// Событие пишет Sentry SDK варианта приложения в его стенде Docker Compose, release равен SHA снимка варианта.
const variant = process.argv[2];
const rounds = process.argv[3] ?? "1";
if (!variant) {
  console.error("Usage: node src/evals/collect.ts <variant> [rounds]");
  process.exit(2);
}

const corpus = JSON.parse(await readFile(join(corpusDir, "cases.json"), "utf8"));
const workspace = await createWorkspace({ files: await variantFiles(corpus.application, variant) });
try {
  await prepareApp(workspace);
  const options = { cwd: workspace.dir, env: workspace.env, timeoutMs: 300_000 };
  const checks: Record<string, boolean> = {};
  for (const target of ["test", "lint"]) {
    checks[target] = (await run("make", [target], options)).code === 0;
  }
  const port = await new Promise<number>((done) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port: free } = probe.address() as { port: number };
      probe.close(() => done(free));
    });
  });
  const runId = `collect-${variant}`;
  const { uid, gid } = userInfo();
  // Стенд приложения даёт событиям те же пути и окружение, что у исходной версии.
  const compose = (...args: string[]) =>
    run("docker", ["compose", "-p", runId, ...args], {
      cwd: workspace.dir,
      env: {
        ...(process.env as Record<string, string>),
        RELEASE: workspace.baseSha,
        RUN_ID: runId,
        APP_PORT: String(port),
        LOCAL_UID: String(uid),
        LOCAL_GID: String(gid),
      },
      timeoutMs: 900_000,
    });
  const dataDir = join(workspace.dir, "var");
  await mkdir(dataDir, { recursive: true });
  try {
    const up = await compose("up", "--build", "-d", "--wait");
    if (up.code !== 0) throw new Error(up.output.slice(-2000));
    const traffic = await compose(
      "exec",
      "-T",
      "-e",
      `TRAFFIC_RUN_ID=${runId}`,
      "-e",
      `ROUNDS=${rounds}`,
      "app",
      "node",
      "scripts/traffic.ts",
    );
    const report = JSON.parse(traffic.output.slice(traffic.output.indexOf("{")));
    await mkdir(join(corpusDir, "events"), { recursive: true });
    await copyFile(join(dataDir, "events.jsonl"), join(corpusDir, "events", `${variant}.jsonl`));
    await copyFile(
      join(dataDir, "requests.jsonl"),
      join(corpusDir, "events", `${variant}.requests.jsonl`),
    );
    const statuses = report.results.map((item: any) => `${item.operation}=${item.status}`);
    console.log(
      JSON.stringify(
        { variant, release: workspace.baseSha, runId, rounds, checks, statuses },
        null,
        2,
      ),
    );
  } finally {
    await compose("down", "--rmi", "local");
  }
} finally {
  await disposeWorkspace(workspace);
}
