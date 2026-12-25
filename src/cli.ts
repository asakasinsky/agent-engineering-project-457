import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { killAll } from "./proc.ts";
import { runWorkflow } from "./workflow.ts";
import { agentRoot } from "./workspace.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    phase: { type: "string" },
    "dry-run": { type: "boolean" },
    out: { type: "string" },
  },
});
if (!positionals[0]) {
  console.error(
    "Usage: node src/cli.ts <run-input.json> [--phase investigate|repair|ci] [--dry-run] [--out <file>]",
  );
  process.exit(2);
}
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    killAll();
    process.exit(130);
  });
}

const input = JSON.parse(await readFile(resolve(positionals[0]), "utf8"));
if (values.phase) input.phase = values.phase;
if (values["dry-run"]) input.dryRun = true;

const result = await runWorkflow(input);
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const journal = resolve(
  values.out ?? join(agentRoot, "var", "runs", `${stamp}-${result.incidentKey}.json`),
);
await mkdir(dirname(journal), { recursive: true });
await writeFile(journal, `${JSON.stringify(result, null, 2)}\n`);

const { publication } = result;
console.log(
  JSON.stringify(
    {
      stop: result.stop,
      detail: result.detail,
      mode: result.mode,
      model: result.model,
      incidentKey: result.incidentKey,
      baseSha: result.baseSha,
      issueUrl: publication?.issueUrl,
      prUrl: publication?.prUrl,
      ciStatus: publication?.ciStatus,
      ciUrl: publication?.ciUrl,
      journal,
    },
    null,
    2,
  ),
);
const success = ["INVESTIGATED", "ISSUE_OPENED", "VERIFIED_LOCAL", "DRY_RUN", "PR_OPENED"];
process.exit(success.includes(result.stop) ? 0 : 1);
