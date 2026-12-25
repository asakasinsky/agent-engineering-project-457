import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { after, before, test } from "node:test";
import { Github } from "../src/github.ts";
import { cleanEnv, run } from "../src/proc.ts";
import { commitTitle } from "../src/texts.ts";
import { agentRoot } from "../src/workspace.ts";

const home = mkdtempSync(`${tmpdir()}/incident-home-`);
const secrets = {
  OPENAI_API_KEY: "model-secret",
  MODEL_API_KEY: "model-secret",
  GITHUB_TOKEN: "github-secret",
};
const saved = { ...process.env };

before(() => Object.assign(process.env, secrets));
after(() => {
  for (const name of Object.keys(secrets)) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

test("команды приложения не получают ключ модели и токен GitHub", async () => {
  const script = "process.stdout.write(JSON.stringify(process.env))";
  const result = await run(process.execPath, ["-e", script], { cwd: home, env: cleanEnv(home) });
  assert.equal(result.code, 0);
  assert.ok(!result.output.includes("secret"), result.output);
  assert.equal(JSON.parse(result.output).HOME, home);
});

test("по истечении времени завершается вся группа процессов", async () => {
  const started = Date.now();
  const script = "sleep 30 & echo $!; sleep 30";
  const result = await run("sh", ["-c", script], {
    cwd: home,
    env: cleanEnv(home),
    timeoutMs: 300,
  });
  assert.equal(result.timedOut, true);
  assert.ok(Date.now() - started < 5000);
  const child = Number(result.output.trim());
  assert.throws(() => process.kill(child, 0), { code: "ESRCH" });
});

test("токен уходит настоящему GitHub и не уходит на адрес из apiBase", async () => {
  const original = globalThis.fetch;
  const seen: (string | null)[] = [];
  globalThis.fetch = async (_url, init) => {
    seen.push(new Headers(init?.headers).get("authorization"));
    return Response.json([]);
  };
  try {
    await new Github({
      repository: "student/incident-lab",
      apiBase: "http://127.0.0.1:9",
    }).findIssue("x");
    await new Github({ repository: "student/incident-lab" }).findIssue("x");
  } finally {
    globalThis.fetch = original;
  }
  assert.deepEqual(seen, [null, "Bearer github-secret"]);
});

test("сбой сверки после потерянного ответа не создаёт второе issue", async () => {
  const original = globalThis.fetch;
  const marker = "<!-- incident-key: k -->";
  const issue = { number: 1, html_url: "http://github.invalid/1", body: marker, state: "open" };
  let posts = 0;
  let statuses: number[] = [];
  // Запись выполняется, ответ на неё теряется; чтения отвечают по списку statuses.
  globalThis.fetch = async (_url, init) => {
    if (init?.method === "POST") {
      posts += 1;
      return Response.json({ message: "lost" }, { status: 502 });
    }
    const status = statuses.shift() ?? 200;
    return Response.json(status === 200 ? (posts ? [issue] : []) : {}, { status });
  };
  try {
    const github = new Github({
      repository: "student/incident-lab",
      apiBase: "http://127.0.0.1:9",
    });
    statuses = [200, 502];
    assert.equal((await github.ensureIssue(marker, "t", "b")).number, 1);
    assert.equal(posts, 1);
    posts = 0;
    statuses = [200, 502, 502];
    await assert.rejects(github.ensureIssue(marker, "t", "b"), { code: "GITHUB_REQUEST_FAILED" });
    assert.equal(posts, 1);
  } finally {
    globalThis.fetch = original;
  }
});

test("HTTP-адаптер отвечает на /health и /check и ограничивает размер запроса", async () => {
  const server = spawn(process.execPath, ["src/server.ts"], {
    cwd: agentRoot,
    env: { ...process.env, PORT: "0", HOST: "127.0.0.1" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  try {
    const line = await new Promise<string>((done) =>
      server.stdout.once("data", (chunk) => done(String(chunk))),
    );
    const origin = `http://${JSON.parse(line).listening}`;
    const health = await fetch(`${origin}/health`);
    assert.equal(health.status, 200);
    const post = async (body: string) => {
      const response = await fetch(`${origin}/check`, { method: "POST", body });
      return [response.status, await response.json()];
    };
    assert.deepEqual(await post(JSON.stringify({ operation: "ingest", events: "" })), [
      200,
      { incidents: [], rejected: [] },
    ]);
    assert.deepEqual(await post(JSON.stringify({ operation: "unknown" })), [
      200,
      { error: "UNKNOWN_OPERATION" },
    ]);
    const large = JSON.stringify({ operation: "ingest", events: "x".repeat(4 * 1024 * 1024) });
    assert.deepEqual(await post(large), [200, { error: "INPUT_LIMIT" }]);
  } finally {
    server.kill("SIGTERM");
  }
});

test("заголовок коммита начинается со строчной буквы и не длиннее 100 символов", () => {
  assert.equal(
    commitTitle("/api/search", "GET /api/search падал с 500."),
    "fix(search): get /api/search падал с 500",
  );
  assert.equal(
    commitTitle("/api/search", "Передавать параметр q"),
    "fix(search): передавать параметр q",
  );
  const long = commitTitle("/api/cart", `исправить ${"слово ".repeat(30)}`);
  assert.ok(long.length <= 100);
  assert.ok(long.endsWith("слово"));
});
