import { CheckError, isRecord, resolveConfig } from "./config.ts";
import { calibrate, compare } from "./evals/compare.ts";
import { grade } from "./evals/grade.ts";
import { judge } from "./evals/judge.ts";
import { suite } from "./evals/suite.ts";
import { ingest, type SdkEvent } from "./incident.ts";
import { ALL_TOOLS, callTool, type ToolResult } from "./tools.ts";
import { investigate, publishIssue, runWorkflow } from "./workflow.ts";
import { changedFiles, createWorkspace, disposeWorkspace, type Repository } from "./workspace.ts";

async function tools(input: Record<string, unknown>) {
  const workspace = await createWorkspace(input.repository as Repository);
  try {
    const event = (isRecord(input.event) ? input.event : { event_id: "" }) as SdkEvent;
    const context = { workspace, event, config: resolveConfig(input.config) };
    const results: ToolResult[] = [];
    for (const call of Array.isArray(input.calls) ? input.calls : []) {
      const name = isRecord(call) ? String(call.name) : "";
      results.push(await callTool(context, ALL_TOOLS, name, isRecord(call) ? call.arguments : {}));
    }
    return { results, changedFiles: await changedFiles(workspace), baseSha: workspace.baseSha };
  } finally {
    await disposeWorkspace(workspace);
  }
}

// Операции контракта docs/contracts.md. Команда запуска workflow зовёт тот же runWorkflow.
export async function check(body: unknown): Promise<unknown> {
  if (!isRecord(body)) return { error: "INVALID_REQUEST" };
  try {
    switch (body.operation) {
      case "ingest": {
        const filters = isRecord(body.filters) ? body.filters : {};
        return ingest(typeof body.events === "string" ? body.events : "", {
          runId: typeof filters.runId === "string" ? filters.runId : undefined,
          release: typeof filters.release === "string" ? filters.release : undefined,
        });
      }
      case "tools":
        return await tools(body);
      case "investigate":
        return await investigate(body);
      case "publish_issue":
        return await publishIssue(body);
      case "run":
        return await runWorkflow(body.input);
      case "grade":
        return await grade(body.run, body.label);
      case "suite":
        return await suite(body);
      case "compare":
        return compare(body.left, body.right, body.seed);
      case "judge":
        return await judge(body.run, body.model);
      case "calibrate":
        return calibrate(body.rows);
      default:
        return { error: "UNKNOWN_OPERATION" };
    }
  } catch (error) {
    if (error instanceof CheckError) {
      return { error: error.code, ...(error.detail ? { detail: error.detail } : {}) };
    }
    return {
      error: "INTERNAL_ERROR",
      detail: String((error as Error)?.message ?? error).slice(0, 1000),
    };
  }
}
