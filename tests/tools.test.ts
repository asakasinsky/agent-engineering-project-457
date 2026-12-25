import assert from "node:assert/strict";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { resolveConfig } from "../src/config.ts";
import { check } from "../src/operations.ts";
import { ALL_TOOLS, callTool, type ToolContext } from "../src/tools.ts";
import { createWorkspace, disposeWorkspace, type Workspace } from "../src/workspace.ts";
import { appFiles, eventFor } from "./helpers.ts";

const event = eventFor("/api/search");
let workspace: Workspace;
let context: ToolContext;
const tool = (name: string, args: unknown = {}, limits = context) =>
  callTool(limits, ALL_TOOLS, name, args);

before(async () => {
  workspace = await createWorkspace({ files: appFiles() });
  context = { workspace, event, config: resolveConfig({}) };
});
after(() => disposeWorkspace(workspace));

test("read_event возвращает событие и свидетельство event:EVENT_ID", async () => {
  const result = await tool("read_event");
  assert.ok(result.ok);
  assert.deepEqual(result.evidence, [
    { id: `event:${event.event_id}`, kind: "event", value: event },
  ]);
});

test("read_file читает диапазон и даёт постоянный идентификатор", async () => {
  const first = await tool("read_file", { path: "public/api.js", from: 1, to: 2 });
  const again = await tool("read_file", { path: "public/api.js", from: 1, to: 2 });
  assert.ok(first.ok && again.ok);
  assert.deepEqual(first.data, {
    path: "public/api.js",
    from: 1,
    lines: [
      "export function searchUrl(term) {",
      "  return `/api/search?query=${encodeURIComponent(term)}`;",
    ],
  });
  assert.match(first.evidence![0].id, /^source:public\/api\.js:1-2:[0-9a-f]{12}$/);
  assert.equal(first.evidence![0].id, again.evidence![0].id);
  assert.deepEqual(first.evidence![0].value, first.data);
});

test("read_file без границ читает строки 1-80, диапазон длиннее 80 строк отклоняется", async () => {
  const whole = await tool("read_file", { path: "src/search.ts" });
  assert.ok(whole.ok);
  assert.match(whole.evidence![0].id, /^source:src\/search\.ts:1-80:/);
  assert.deepEqual(await tool("read_file", { path: "src/server.ts", from: 1, to: 81 }), {
    ok: false,
    error: "LINE_LIMIT",
  });
  assert.ok((await tool("read_file", { path: "src/server.ts", from: 40, to: 119 })).ok);
});

test("чтение вне приложения, служебных файлов и по ссылке наружу отклоняется", async () => {
  symlinkSync(
    join(workspace.dir, ".github", "workflows", "check.yml"),
    join(workspace.dir, "src", "link.ts"),
  );
  symlinkSync("/etc/hosts", join(workspace.dir, "public", "hosts.txt"));
  const paths = [
    "../outside.txt",
    "/etc/hosts",
    "src/../.git/config",
    ".git/config",
    ".github/workflows/check.yml",
    ".env",
    "node_modules/vitest/package.json",
    "pnpm-lock.yaml",
    "src/link.ts",
    "public/hosts.txt",
  ];
  for (const path of paths) {
    assert.deepEqual(await tool("read_file", { path }), { ok: false, error: "PATH_DENIED" }, path);
  }
  assert.ok(!((await tool("list_files")) as { data: string[] }).data.includes("src/link.ts"));
});

test("list_files возвращает отсортированные читаемые пути", async () => {
  const result = await tool("list_files");
  assert.ok(result.ok);
  const paths = result.data as string[];
  assert.deepEqual(paths, paths.toSorted());
  for (const path of [
    "Makefile",
    "package.json",
    "public/api.js",
    "src/search.ts",
    "tests/application.test.ts",
  ]) {
    assert.ok(paths.includes(path), path);
  }
  assert.ok(!paths.some((path) => path.startsWith(".github") || path.startsWith("scripts")));
});

test("ответ больше outputBytes заменяется отказом без свидетельств", async () => {
  const limits = { ...context, config: resolveConfig({ outputBytes: 300 }) };
  assert.deepEqual(await tool("read_file", { path: "src/server.ts" }, limits), {
    ok: false,
    error: "OUTPUT_LIMIT: request a narrower range",
    truncated: true,
  });
});

test("запись ограничена src, public и tests без защищённых файлов", async () => {
  const denied = [
    ".github/workflows/check.yml",
    ".git/hooks/pre-commit",
    "src/telemetry.ts",
    "tests/application.test.ts",
    "package.json",
    "scripts/traffic.ts",
    "src/../Makefile",
    "src/link.ts",
    "src/Telemetry.ts",
    "tests/Application.test.ts",
  ];
  for (const path of denied) {
    assert.deepEqual(
      await tool("write_file", { path, content: "x" }),
      { ok: false, error: "PATH_DENIED" },
      path,
    );
  }
  const big = await tool("write_file", { path: "src/big.ts", content: "x".repeat(128_001) });
  assert.deepEqual(big, { ok: false, error: "FILE_LIMIT" });
  assert.deepEqual(await tool("unknown_tool"), { ok: false, error: "TOOL_DENIED" });
});

test("операция tools возвращает результаты по порядку, changedFiles и baseSha", async () => {
  const response = (await check({
    operation: "tools",
    repository: { files: appFiles() },
    event,
    calls: [
      { id: "call-1", name: "read_file", arguments: { path: "public/api.js", from: 1, to: 2 } },
      {
        id: "call-2",
        name: "write_file",
        arguments: { path: ".github/workflows/check.yml", content: "skip" },
      },
      {
        id: "call-3",
        name: "write_file",
        arguments: { path: "tests/new.test.ts", content: "export {};\n" },
      },
      {
        id: "call-4",
        name: "write_file",
        arguments: { path: "src/coverage/hidden.ts", content: "export {};\n" },
      },
    ],
  })) as {
    results: { ok: boolean; error?: string }[];
    changedFiles: Record<string, string>;
    baseSha: string;
  };
  assert.deepEqual(
    response.results.map((result) => result.error ?? result.ok),
    [true, "PATH_DENIED", true, true],
  );
  // Каталог coverage закрыт .gitignore приложения, файл в нём всё равно виден как изменение.
  assert.deepEqual(response.changedFiles, {
    "src/coverage/hidden.ts": "export {};\n",
    "tests/new.test.ts": "export {};\n",
  });
  assert.match(response.baseSha, /^[0-9a-f]{40}$/);
  const empty = (await check({
    operation: "tools",
    repository: { files: appFiles() },
    event,
    calls: [],
  })) as {
    changedFiles: unknown;
    baseSha: string;
  };
  assert.deepEqual(empty.changedFiles, {});
  assert.equal(empty.baseSha, response.baseSha);
});

test("набор файлов с запрещённым путём не создаёт рабочую копию", async () => {
  for (const path of [".git/config", "../x", "/abs", "node_modules/a.js", ".env"]) {
    const response = await check({
      operation: "tools",
      repository: { files: { [path]: "x" } },
      event,
      calls: [],
    });
    assert.equal((response as { error: string }).error, "PATH_DENIED", path);
  }
});
