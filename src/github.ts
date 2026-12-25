import { CheckError, isRecord } from "./config.ts";

export type GithubConfig = {
  repository: string;
  base?: string;
  apiBase?: string;
  ciTimeoutMs?: number;
  checks?: string[];
};

export type Publication = {
  issueUrl?: string;
  issueNumber?: number;
  prUrl?: string;
  prNumber?: number;
  branch?: string;
  commitSha?: string;
  treeSha?: string;
  ciStatus?: "success" | "failure" | "pending";
  ciUrl?: string;
};

type Response = { status: number; data: any };
// Запись с sha: null удаляет файл из дерева.
export type TreeEntry = { path: string; mode: "100644"; type: "blob" } & (
  | { content: string }
  | { sha: null }
);

const REAL_API = "https://api.github.com";
const TEMPLATE = "hexlet-components/incident-lab";

export function targetError(github: unknown): string | null {
  const repository = isRecord(github) ? github.repository : undefined;
  if (typeof repository !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repository))
    return "GITHUB_TARGET_DENIED";
  // Имя из точек fetch свернул бы в другой адрес API.
  if (repository.split("/").some((part) => /^\.+$/.test(part))) return "GITHUB_TARGET_DENIED";
  return repository.toLowerCase() === TEMPLATE ? "GITHUB_TARGET_DENIED" : null;
}

export class Github {
  readonly repository: string;
  readonly base: string;
  readonly ciTimeoutMs: number;
  private readonly checks: string[];
  private readonly api: string;
  private readonly token?: string;

  constructor(config: GithubConfig) {
    if (targetError(config)) throw new CheckError("GITHUB_TARGET_DENIED");
    this.repository = config.repository;
    this.base = config.base ?? "main";
    this.ciTimeoutMs = config.ciTimeoutMs ?? 300_000;
    this.checks = Array.isArray(config.checks) ? config.checks.map(String) : ["check", "lint"];
    this.api = (config.apiBase ?? REAL_API).replace(/\/+$/, "");
    // Токен уходит только настоящему GitHub: подставной сервер из apiBase его не получает.
    if (this.api === REAL_API)
      this.token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || undefined;
  }

  private async call(method: string, path: string, body?: unknown): Promise<Response> {
    const url = `${this.api}/repos/${this.repository}${path}`;
    const failed = (error: Error) => ({ status: 0, data: { message: error.message } });
    return fetch(url, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "incident-agent",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    }).then(
      async (response) => ({
        status: response.status,
        data: await response.json().catch(() => null),
      }),
      failed,
    );
  }

  private async get(path: string, missing: number[] = []): Promise<any> {
    const response = await this.call("GET", path);
    if (missing.includes(response.status)) return null;
    if (response.status < 200 || response.status >= 300) {
      const reason = response.data?.message ?? "";
      throw new CheckError(
        "GITHUB_REQUEST_FAILED",
        `GET ${path}: ${response.status} ${reason}`.trim(),
      );
    }
    return response.data;
  }

  // Ответ на запись может потеряться после того, как сервер её выполнил. Запись повторяется,
  // только когда сверка подтвердила, что её нет: recover возвращает null. Сбой самой сверки
  // останавливает публикацию, иначе повтор создал бы дубль.
  private async write(
    method: string,
    path: string,
    body: unknown,
    recover: () => Promise<any>,
  ): Promise<any> {
    let failure = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await this.call(method, path, body);
      if (response.status >= 200 && response.status < 300) return response.data;
      failure = `${method} ${path}: ${response.status} ${response.data?.message ?? ""}`;
      const existing = await recover().catch(() => recover());
      if (existing) return existing;
      if (response.status >= 400 && response.status < 500) break;
    }
    throw new CheckError("GITHUB_REQUEST_FAILED", failure.trim());
  }

  private async list(path: string): Promise<any[]> {
    const items: any[] = [];
    for (let page = 1; page <= 50; page++) {
      const batch = await this.get(
        `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`,
      );
      if (!Array.isArray(batch)) break;
      items.push(...batch);
      if (batch.length < 100) break;
    }
    return items;
  }

  async findIssue(marker: string): Promise<{ url: string; number: number } | null> {
    const issues = (await this.list("/issues?state=all")).filter(
      (item) => !item.pull_request && typeof item.body === "string" && item.body.includes(marker),
    );
    const issue = issues.find((item) => item.state === "open") ?? issues[0];
    return issue ? { url: issue.html_url, number: issue.number } : null;
  }

  async ensureIssue(marker: string, title: string, body: string) {
    const existing = await this.findIssue(marker);
    if (existing) return existing;
    const recover = async () => {
      const found = await this.findIssue(marker);
      return found ? { html_url: found.url, number: found.number } : null;
    };
    const created = await this.write("POST", "/issues", { title, body }, recover);
    return { url: created.html_url as string, number: created.number as number };
  }

  // Строит на GitHub коммит с проверенным деревом и двигает ветку вперёд.
  async publishTree(input: {
    branch: string;
    baseSha: string;
    baseTree: string;
    treeSha: string;
    changed: TreeEntry[];
    all: () => Promise<TreeEntry[]>;
    message: string;
  }): Promise<string> {
    const base = await this.get(`/git/commits/${input.baseSha}`, [404, 422]);
    if (!base) throw new CheckError("GITHUB_BASE_NOT_FOUND", input.baseSha);
    const ref = await this.get(`/git/ref/heads/${input.branch}`, [404]);
    const head: string | undefined = ref?.object?.sha;
    if (head) {
      const current = await this.get(`/git/commits/${head}`);
      if (current?.tree?.sha === input.treeSha) return head;
    }
    // Копия из набора файлов может отличаться от дерева на сервере: тогда дерево загружается целиком.
    const body =
      base.tree?.sha === input.baseTree
        ? { base_tree: input.baseTree, tree: input.changed }
        : { tree: await input.all() };
    const tree = await this.write("POST", "/git/trees", body, async () => null);
    if (tree.sha !== input.treeSha)
      throw new CheckError("TREE_MISMATCH", `${tree.sha} != ${input.treeSha}`);
    const commit = await this.write(
      "POST",
      "/git/commits",
      { message: input.message, tree: tree.sha, parents: [head ?? base.sha] },
      async () => null,
    );
    const points = async () => {
      const now = await this.get(`/git/ref/heads/${input.branch}`, [404]);
      return now?.object?.sha === commit.sha ? now : null;
    };
    if (head)
      await this.write(
        "PATCH",
        `/git/refs/heads/${input.branch}`,
        { sha: commit.sha, force: false },
        points,
      );
    else
      await this.write(
        "POST",
        "/git/refs",
        { ref: `refs/heads/${input.branch}`, sha: commit.sha },
        points,
      );
    return commit.sha as string;
  }

  async ensurePull(branch: string, title: string, body: string) {
    const owner = this.repository.split("/")[0];
    const query = `/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}&base=${encodeURIComponent(this.base)}`;
    const find = async () => ((await this.get(query)) as any[])[0] ?? null;
    const existing = await find();
    const pull = existing
      ? await this.write("PATCH", `/pulls/${existing.number}`, { title, body }, async () => null)
      : await this.write("POST", "/pulls", { title, body, head: branch, base: this.base }, find);
    return { url: pull.html_url as string, number: pull.number as number };
  }

  async ciStatus(
    sha: string,
  ): Promise<{ status: "success" | "failure" | "pending"; url?: string }> {
    const data = await this.get(`/commits/${sha}/check-runs?per_page=100`, [404]);
    const runs: any[] = Array.isArray(data?.check_runs) ? data.check_runs : [];
    const bad = [
      "failure",
      "cancelled",
      "timed_out",
      "action_required",
      "startup_failure",
      "stale",
    ];
    const failed = runs.find(
      (item) => item.status === "completed" && bad.includes(item.conclusion),
    );
    if (failed) return { status: "failure", url: failed.html_url };
    // Проверки приходят из разных workflow и появляются по одной: успех требует их все.
    const required = this.checks.map((name) => runs.find((item) => item.name === name));
    const done = required.every(Boolean) && runs.every((item) => item.status === "completed");
    return { status: done ? "success" : "pending", url: (required[0] ?? runs[0])?.html_url };
  }

  async waitForCi(sha: string, timeoutMs = this.ciTimeoutMs) {
    const until = Date.now() + timeoutMs;
    const pause = Math.min(10_000, Math.max(50, Math.floor(timeoutMs / 20)));
    for (;;) {
      const result = await this.ciStatus(sha).catch(() => ({
        status: "pending" as const,
        url: undefined,
      }));
      if (result.status !== "pending" || Date.now() + pause > until) return result;
      await new Promise((wake) => setTimeout(wake, pause));
    }
  }
}
