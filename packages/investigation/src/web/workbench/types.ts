import type { Report, Scope, EvidenceRef } from "../../investigation/types.js";
import type { EvidenceProvenance } from "../../report/provenance.js";

/** Money over the wire: bigint units are serialized as decimal strings. */
export interface WireMoney {
  currency: string;
  units: string;
}
export interface WireBalance {
  settled: WireMoney;
  reserved: WireMoney;
  unknown: WireMoney;
  closingReserve: WireMoney;
  available: WireMoney;
  blockedByUnknown: boolean;
}

/** GET /api/bootstrap → runtime (see provider/deepseek.ts publicRuntime). */
export interface ProviderInfo {
  mode: "demo" | "real" | string;
  billingBasis: string;
  defaultRunUnits?: string;
  totalUnits?: string | null;
  maxCalls?: number | null;
}

export interface InvestigationSummary {
  id: string;
  question: string;
  status: string;
  scope: Scope;
}
export interface SkillSummary {
  id: string;
  hash: string;
  name: string;
  description: string;
  version: string;
  enabled: boolean;
}
/** GET /api/state */
export interface WorkbenchState {
  investigations: InvestigationSummary[];
  skills: SkillSummary[];
  memory: unknown[];
}

export interface ExperienceView {
  reportHash: string;
  scopeRevision: number;
  experienceId: string | null;
  experienceRevision: number | null;
}
export interface ExperienceRow {
  id: string;
  status: "draft" | "confirmed" | "retracted" | string;
  revision: number;
  report_revision: number;
  summary: string;
}
export interface TaskRow {
  id: string;
  role: string;
  status: string;
}
export interface DecisionRow {
  seq: number;
  explanation: string;
  decision: { reasonCode: string; selection?: { model: string } };
}

/** GET /api/investigations/:id */
export interface InvestigationDetail {
  id: string;
  status: string;
  question: string;
  scope: Scope;
  report: Report;
  assessment?: {
    execution: "running" | "finished" | "stopped";
    evidence: "unreviewed" | "needs-evidence" | "model-reviewed";
  };
  provenance?: EvidenceProvenance;
  deadline_at?: string | null;
  limit_units: string;
  context_mode: "native" | "billion";
  budget: WireBalance;
  tasks: TaskRow[];
  decisions: DecisionRow[];
  experiences: ExperienceRow[];
  experienceView: ExperienceView;
}

export interface UploadFile {
  name: string;
  content: string;
  kind: "code" | "log";
}

export interface OpenEvidence {
  ref: EvidenceRef;
  text: string;
}

/** Run an action with shared busy/error handling, then refresh workbench state. */
export type Act = (fn: () => Promise<void>) => Promise<void>;
