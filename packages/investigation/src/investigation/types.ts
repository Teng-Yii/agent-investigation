export interface Scope {
  project: string;
  environment: string;
  version: string;
  timeStart: string;
  timeEnd: string;
  revision: number;
}
export interface EvidenceRef {
  materialId: string;
  revision: number;
  startLine: number;
  endLine: number;
  hash: string;
}
export interface Claim {
  origin?: { role: "code" | "log"; materials: string[] };
  reviewNote?: string;
  text: string;
  evidence: EvidenceRef[];
}
export interface QuotedEvidence {
  materialKind?: Material["kind"];
  sourceKind?:
    | "observation"
    | "hypothesis"
    | "limitation"
    | "context"
    | "premise";
  reason?: string;
  ref: EvidenceRef;
  quote: string;
}
export interface HypothesisReview {
  targetId: string;
  verdict: "supported" | "contradicted" | "unresolved";
  support: QuotedEvidence[];
  context?: QuotedEvidence[];
  limitations?: QuotedEvidence[];
  against: QuotedEvidence[];
  nextCheck: string;
}
export interface ReviewSource {
  materialKind?: Material["kind"];
  id: string;
  ref: EvidenceRef;
  quote: string;
  materialName: string;
}
export interface ReviewTarget {
  kind?: "observation" | "hypothesis";
  id: string;
  role: "code" | "log";
  text: string;
  evidence: EvidenceRef[];
}
export interface Report {
  failures?: import("../report/issues.js").ExecutionFailure[];
  hypothesisReviews?: HypothesisReview[];
  inquiry?: {
    goal: string;
    scopeRevision: number;
    targets: ReviewTarget[];
    omittedTargets: number;
    state: "reviewed" | "incomplete";
    note: string;
  };
  localNotes?: {
    role: "code" | "log";
    materials: string[];
    missing: string[];
    conflicts?: string[];
    nextChecks: string[];
  }[];
  withheld?: (Claim & {
    originalSection: "facts" | "hypotheses";
    reason: string;
  })[];
  outputContract?: "zh-CN-v1";
  facts: Claim[];
  hypotheses: Claim[];
  conflicts: string[];
  missing: string[];
  nextChecks: string[];
}
export interface Material {
  id: string;
  name: string;
  content: string;
  hash: string;
  revision: number;
  scope: Scope;
  deleted: boolean;
  kind: "log" | "code" | "document";
}
export interface InvestigationInput {
  citationReviewPolicy?: "per-claim-v1";
  sourceIds?: string[];
  id: string;
  contextMode?: "native" | "billion";
  memoryEnabled?: boolean;
  cooperationEnabled?: boolean;
  reviewEnabled?: boolean;
  runId?: string;
  deadlineAt?: number;
  skill?: { name: string; hash: string; description: string };
  scope: Scope;
  question?: string;
  notes?: { id: string; text: string }[];
  materials: {
    id: string;
    name: string;
    ref: EvidenceRef;
    preview: string;
    lineCount?: number;
    previewTruncated?: boolean;
    kind?: "log" | "code" | "document";
  }[];
  taskId?: string;
  attemptId?: string;
  role?: "code" | "log" | "history" | "coordinator";
  previousReport?: { scopeRevision: number; runId: string; report: Report };
  priorReports?: Report[];
  reviewTargets?: ReviewTarget[];
  reviewSources?: ReviewSource[];
  omittedReviewSources?: number;
  openQuestions?: string[];
  workingObservations?: { id: string; summary: string; state: "unverified" }[];
}
export interface InvestigationResult {
  billing?: import("../budget/report.js").BillingSummary;
  billingBasis?: "peak-price-upper-bound";
  assessment?: {
    execution: "running" | "finished" | "stopped";
    evidence: "unreviewed" | "needs-evidence" | "model-reviewed";
  };
  provenance?: import("../report/provenance.js").EvidenceProvenance;
  scope?: Scope;
  id: string;
  status: string;
  report: Report;
  cost: {
    currency: string;
    settled: string;
    reserved: string;
    unknown: string;
  };
}
export interface ValidationResult {
  valid: boolean;
  errors: string[];
}
export type InvestigationRunner = (
  input: InvestigationInput,
) => Promise<Report>;
