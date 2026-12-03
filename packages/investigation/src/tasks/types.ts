import type { EvidenceRef, Report } from "../investigation/types.js";
export type ScopeField =
  | "project"
  | "environment"
  | "version"
  | "timeStart"
  | "timeEnd";
export interface TaskSpec {
  investigationId: string;
  role: "code" | "log" | "history";
  scopeRevision: number;
  dependsOn: string[];
  key?: string;
  scopeDependencies?: ScopeField[];
}
export interface Lease {
  leaseId: string;
  taskId: string;
  attemptId: string;
  workerId: string;
  expiry: number;
  scopeRevision: number;
}
export interface Artifact {
  taskId: string;
  attemptId: string;
  scopeRevision: number;
  claims: unknown[];
  evidence: EvidenceRef[];
  openQuestions: string[];
  report?: Report;
}
export interface TaskRow {
  id: string;
  investigation_id: string;
  role: TaskSpec["role"];
  scope_revision: number;
  depends_on: string[];
  scope_dependencies: ScopeField[];
  request_key: string | null;
  status: string;
  lease_id: string | null;
  lease_owner: string | null;
  lease_expires: Date | null;
  attempt_id: string | null;
}
