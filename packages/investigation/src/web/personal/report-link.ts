import type { WorkspaceData } from "./api.js";
import type { Claim, Scope } from "../../investigation/types.js";

export interface FactCitationPosition {
  scope: number;
  fact: number;
  ref: number;
}

export interface RecordSelection {
  incidentId: string;
  runId?: string;
  title: string;
  isDraft?: boolean;
  citation?: FactCitationPosition;
}

export interface WorkbenchLocation {
  projectId: string;
  selection?: RecordSelection;
  error?: string;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The same bare URL can appear before reports in different projects. A browser
// history entry remembers its own actor and project without storing draft text.
export function rememberedProjectForEntry(
  state: unknown,
  actor: string,
  fallback: string | null,
) {
  const entry = (
    state as { investigationProject?: { actor?: string; id?: string } } | null
  )?.investigationProject;
  return entry?.actor === actor && typeof entry.id === "string"
    ? entry.id
    : fallback;
}

export function resolveWorkbenchLocation(
  hash: string,
  workspace: WorkspaceData,
  rememberedProject: string | null,
): WorkbenchLocation {
  const projectId =
    workspace.projects.find(({ id }) => id === rememberedProject)?.id ?? "";
  if (!hash.startsWith("#investigation")) return { projectId };
  const separator = hash.indexOf("?");
  const path = separator < 0 ? hash : hash.slice(0, separator);
  const [prefix, ...ids] = path.toLowerCase().split("/");
  if (
    prefix !== "#investigation" ||
    ids.length !== 3 ||
    !ids.every((id) => uuid.test(id))
  )
    return { projectId, error: "调查报告链接格式不正确，请核对完整链接。" };
  const [project, incidentId, runId] = ids;
  if (!workspace.projects.some(({ id }) => id === project))
    return {
      projectId,
      error: "调查报告所属项目不存在，或当前账号无权访问。",
    };
  const selection: RecordSelection = { incidentId, runId, title: "调查报告" };
  if (separator >= 0) {
    const params = new URLSearchParams(hash.slice(separator + 1));
    const values = ["scope", "fact", "ref"].map((key) => params.get(key) ?? "");
    const [scope, fact, ref] = values.map(Number);
    if (
      params.size !== 3 ||
      !values.every(
        (value) =>
          /^(0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value)),
      ) ||
      scope < 1
    )
      return {
        projectId: project,
        error: "调查报告的证据链接格式不正确，请核对完整链接。",
      };
    selection.citation = { scope, fact, ref };
  }
  return { projectId: project, selection };
}

export function resolveFactCitation(
  run: {
    id: string;
    scope?: Pick<Scope, "revision">;
    report: { facts: Pick<Claim, "evidence">[] };
  },
  runId: string,
  position: FactCitationPosition,
) {
  if (run.id !== runId || run.scope?.revision !== position.scope) return;
  const citation = run.report.facts[position.fact]?.evidence[position.ref];
  if (
    citation &&
    uuid.test(citation.materialId) &&
    /^[0-9a-f]{64}$/i.test(citation.hash) &&
    Number.isSafeInteger(citation.revision) &&
    citation.revision >= 1 &&
    Number.isSafeInteger(citation.startLine) &&
    citation.startLine >= 1 &&
    Number.isSafeInteger(citation.endLine) &&
    citation.endLine >= citation.startLine
  )
    return citation;
}

export function matchesRecord(
  item: { id: string; project_id: string; investigations: { id: string }[] },
  projectId: string,
  selection: RecordSelection,
) {
  return (
    item.id === selection.incidentId &&
    item.project_id === projectId &&
    (!selection.runId ||
      item.investigations.some(({ id }) => id === selection.runId))
  );
}
