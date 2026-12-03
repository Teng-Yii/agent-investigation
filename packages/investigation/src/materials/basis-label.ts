import type { InvestigationInput } from "../investigation/types.js";

export const BASIS_SNAPSHOT_LABEL = "预置依据（非运行观测）";
export const REPOSITORY_CONTEXT_LABEL = "仓库索引与说明（非运行观测）";

export function isBasisSnapshot(
  material: Pick<InvestigationInput["materials"][number], "name" | "kind">,
): boolean {
  return (
    material.kind === "document" &&
    material.name.startsWith(BASIS_SNAPSHOT_LABEL + " · ")
  );
}

export function isNonRuntimeSnapshot(
  material: Pick<InvestigationInput["materials"][number], "name" | "kind">,
): boolean {
  return (
    isBasisSnapshot(material) ||
    (material.kind === "document" &&
      material.name.startsWith(REPOSITORY_CONTEXT_LABEL + " · "))
  );
}
