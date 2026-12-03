export interface Money {
  currency: string;
  units: bigint;
}
export interface BudgetScope {
  investigationId: string;
  experimentId?: string;
  scopeRevision?: number;
}
export interface ReserveInput {
  scope: BudgetScope;
  unitScale?: number;
  quote?: Record<string, unknown>;
  attemptId: string;
  maximum: Money;
  kind: "investigation" | "judge" | "memory" | "compression";
}
export interface Reservation {
  id: string;
  attemptId: string;
}
export interface Balance {
  settled: Money;
  reserved: Money;
  unknown: Money;
  closingReserve: Money;
  available: Money;
}
