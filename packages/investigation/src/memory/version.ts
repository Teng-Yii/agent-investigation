import { createHash } from "node:crypto";
export class ExperienceConflict extends Error {
  constructor() {
    super("报告或经验版本已变化，请重新查看后再确认或撤回");
  }
}
export type ExperienceView = {
  investigationId: string;
  scopeRevision: number;
  reportHash: string;
  experienceId: string | null;
  experienceRevision: number | null;
};
function canonical(value: any): any {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    );
  return value;
}
export function reportHash(report: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonical(report)))
    .digest("hex");
}
export function parseExperienceView(
  investigationId: string,
  value: any,
): ExperienceView {
  if (
    !value ||
    !Number.isSafeInteger(value.scopeRevision) ||
    value.scopeRevision < 1 ||
    !/^[a-f0-9]{64}$/.test(value.reportHash) ||
    !(
      (value.experienceId === null && value.experienceRevision === null) ||
      (typeof value.experienceId === "string" &&
        /^[a-f0-9-]{36}$/.test(value.experienceId) &&
        Number.isSafeInteger(value.experienceRevision) &&
        value.experienceRevision > 0)
    )
  )
    throw new ExperienceConflict();
  return {
    investigationId,
    scopeRevision: value.scopeRevision,
    reportHash: value.reportHash,
    experienceId: value.experienceId,
    experienceRevision: value.experienceRevision,
  };
}
export function assertViewedSource(inv: any, view: ExperienceView): void {
  if (
    !inv ||
    inv.id !== view.investigationId ||
    inv.scope.revision !== view.scopeRevision ||
    !inv.report ||
    reportHash(inv.report) !== view.reportHash ||
    !["completed", "partial"].includes(inv.status)
  )
    throw new ExperienceConflict();
}
