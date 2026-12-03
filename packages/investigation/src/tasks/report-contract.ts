import { validationResult, validationIssues } from "../report/issues.js";
import { createHash } from "node:crypto";
import type {
  InvestigationInput,
  Material,
  Scope,
} from "../investigation/types.js";
import { isNonRuntimeSnapshot } from "../materials/basis-label.js";
import type { MaterialStore } from "../materials/store.js";
import { validateGeneratedReport } from "../report/presentation.js";
import { reportStructureErrors } from "../report/contract.js";
export type RecoveryContract = "zh-CN-v1" | "demo-legacy";
type Selected = InvestigationInput["materials"];
export function materialInputs(materials: Material[]): Selected {
  return materials.map((m) => ({
    id: m.id,
    name: m.name,
    kind: m.kind,
    preview: "",
    ref: {
      materialId: m.id,
      revision: m.revision,
      hash: m.hash,
      startLine: 1,
      endLine: Math.min(200, m.content.split("\n").length),
    },
  }));
}
export function roleMaterials(
  materials: Selected,
  role: "code" | "log",
): Selected {
  return materials.filter((m) =>
    role === "code"
      ? m.kind === "code"
      : m.kind !== "code" && !isNonRuntimeSnapshot(m),
  );
}
export function materialFingerprint(materials: Selected): string {
  return createHash("sha256")
    .update(
      JSON.stringify(
        materials
          .map((m) => m.ref)
          .sort((a, b) => a.materialId.localeCompare(b.materialId)),
      ),
    )
    .digest("hex");
}
export function matchesMaterials(
  key: string | null,
  materials: Selected,
): boolean {
  return !!key?.endsWith(":" + materialFingerprint(materials));
}
export function missingRoles(
  materials: Selected,
  available: readonly string[],
): string[] {
  if (
    !roleMaterials(materials, "code").length ||
    !roleMaterials(materials, "log").length
  )
    return [];
  return ["code", "log"].filter((role) => !available.includes(role));
}
/** Strict by default. Legacy English is allowed only by an explicit demo caller;
 * scope, source binding, and single-model output limits remain enforced. */
export async function validateTaskReport(
  report: unknown,
  scope: Scope,
  store: MaterialStore,
  allowed: string[],
  contract: RecoveryContract = "zh-CN-v1",
  requireClassifiedReviews = false,
) {
  const structure = reportStructureErrors(report);
  if (structure.length)
    return validationResult(validationIssues(structure, "REPORT_STRUCTURE"));
  const result = await validateGeneratedReport(
    report,
    scope,
    store,
    allowed,
    requireClassifiedReviews,
  );
  return validationResult(
    contract === "demo-legacy"
      ? result.issues.filter((i) => i.code !== "NON_CHINESE_PROSE")
      : result.issues,
  );
}
