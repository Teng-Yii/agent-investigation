import { createHash } from "node:crypto";
import type { Pool } from "pg";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import type { InvestigationInput } from "../investigation/types.js";
import { SourceService, type RunBinding } from "./service.js";
import { WEB_READ_REQUEST, type CollectionRequest } from "./types.js";

function requestVariant(
  kind: CollectionRequest["kind"],
  fields: Record<string, unknown>,
  required: string[] = [],
) {
  return {
    type: "object",
    properties: { kind: { type: "string", enum: [kind] }, ...fields },
    required: ["kind", ...required],
    additionalProperties: false,
  };
}

/** These tools are registered only for a server-bound single-Agent team investigation. */
export async function createSourceTools(
  pool: Pool,
  input: InvestigationInput,
  sessionId: string,
): Promise<ToolDefinition[]> {
  if (!input.sourceIds?.length || input.role || !input.runId) return [];
  const relation = (
    await pool.query(
      "SELECT r.incident_id,r.created_by,i.project_id FROM incident_investigations r JOIN incidents i ON i.id=r.incident_id WHERE r.investigation_id=$1",
      [input.id],
    )
  ).rows[0];
  if (!relation) throw Error("Source investigation has no project binding");
  const service = new SourceService(pool);
  const binding: RunBinding = {
    investigationId: input.id,
    runId: input.runId,
    scopeRevision: input.scope.revision,
    sessionId,
  };
  const key = (callId: string) => {
    const h = createHash("sha256")
      .update(sessionId + ":" + callId)
      .digest("hex")
      .slice(0, 32);
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  };
  const check = async (sourceId: string) => {
    if (!input.sourceIds!.includes(sourceId))
      throw Error("Source is not selected");
    await service.boundSources(
      relation.created_by,
      relation.incident_id,
      binding,
    );
  };
  const output: ToolDefinition["output"] = {
    schema: {},
    render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }],
  };
  return [
    {
      name: "source_list",
      description:
        "List the repository, website/API, SSH or MCP targets explicitly authorized for this investigation and environment. Credentials are never returned. Target configuration cannot be changed by the Agent.",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      output,
      execute: async (_args, exec) => {
        exec.signal.throwIfAborted();
        return service.boundSources(
          relation.created_by,
          relation.incident_id,
          binding,
        );
      },
    },
    {
      name: "source_inspect",
      description:
        "Inspect an authorized target: repository view/ref/commit or website GET status, or discover allowed MCP tool schemas. A URL or successful connection does not prove deployed version or access to protected platform data.",
      parameters: {
        type: "object",
        properties: { sourceId: { type: "string" } },
        required: ["sourceId"],
        additionalProperties: false,
      },
      output,
      execute: async (args, exec) => {
        const { sourceId } = args as { sourceId: string };
        await check(sourceId);
        return service.check(
          relation.created_by,
          relation.project_id,
          sourceId,
          key(exec.callId),
          exec.signal,
        );
      },
    },
    {
      name: "source_collect",
      description:
        "Collect bounded read-only evidence from an authorized target and save a redacted immutable snapshot. Repository: list or literal search with optional relative path/offset, then read a selected path and line range. Repository indexes/docs are context, not runtime observations. Web: use the listed defaultRequest for the configured URL or add an allowed path from returned links; only read is supported. Logs: ISO timeStart/timeEnd within scope, query, includeArchives. Database: allowed table/filters/limit. MCP: allowed tool/arguments. No shell/arbitrary SQL or new target URL. Check commit/worktree/version and truncation; cite the material ref returned by a successful collection and verify it with material_read. Source IDs, connection checks and tool call IDs are not material refs. If no evidence is available, return a gap in missing and leave unsupported claims out. Maximum 8 collections per run.",
      parameters: {
        type: "object",
        properties: {
          sourceId: { type: "string" },
          request: {
            oneOf: [
              requestVariant("web", {
                action: { type: "string", enum: [WEB_READ_REQUEST.action] },
                path: {
                  type: "string",
                  maxLength: 2048,
                  description:
                    "Optional path within the configured scope. Omit to read the configured URL.",
                },
              }),
              requestVariant(
                "repository",
                {
                  action: { type: "string", enum: ["list", "search", "read"] },
                  path: { type: "string", maxLength: 2048 },
                  offset: { type: "integer", minimum: 0 },
                  startLine: { type: "integer", minimum: 1 },
                  endLine: { type: "integer", minimum: 1 },
                  query: { type: "string", maxLength: 200 },
                },
                ["action"],
              ),
              requestVariant(
                "logs",
                {
                  timeStart: { type: "string" },
                  timeEnd: { type: "string" },
                  query: { type: "string", maxLength: 200 },
                  includeArchives: { type: "boolean" },
                },
                ["timeStart", "timeEnd", "query", "includeArchives"],
              ),
              requestVariant(
                "database",
                {
                  table: { type: "string" },
                  filters: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        column: { type: "string" },
                        op: { type: "string", enum: ["eq", "gte", "lte"] },
                        value: {},
                      },
                      required: ["column", "op", "value"],
                      additionalProperties: false,
                    },
                  },
                  limit: { type: "integer", minimum: 1, maximum: 200 },
                },
                ["table", "filters", "limit"],
              ),
              requestVariant(
                "mcp",
                { tool: { type: "string" }, arguments: { type: "object" } },
                ["tool", "arguments"],
              ),
            ],
          },
        },
        required: ["sourceId", "request"],
        additionalProperties: false,
      },
      output,
      execute: async (args, exec) => {
        const { sourceId, request } = args as {
          sourceId: string;
          request: unknown;
        };
        await check(sourceId);
        const material = await service.collect(
          relation.created_by,
          relation.incident_id,
          { sourceId, requestKey: key(exec.callId), request },
          exec.signal,
          binding,
        );
        if (!input.materials.some((m) => m.id === material.materialId))
          input.materials.push({
            id: material.materialId,
            name: material.name,
            kind: material.kind,
            ref: material.ref,
            preview: material.preview,
            lineCount: material.lineCount,
            previewTruncated: true,
          });
        return material;
      },
    },
  ];
}
