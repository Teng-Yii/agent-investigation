import type { Pool } from "pg";
import type { EvidenceRef, Scope } from "../investigation/types.js";
import type { MaterialStore } from "../materials/store.js";
import { compatibleMaterial } from "../report/validate.js";
export type RestoreResult =
  | {
      status: "restored";
      text: string;
      ref: EvidenceRef;
      estimatedTokens: number;
      estimateKind: "domain-utf8-byte-estimate";
    }
  | { status: "not_found" | "invalidated" }
  | { status: "budget_exceeded"; estimatedTokens: number };
export async function restoreEvidence(
  pool: Pool,
  store: MaterialStore,
  investigationId: string,
  ref: EvidenceRef,
  maxTokens: number,
): Promise<RestoreResult> {
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 1)
    throw new Error("Invalid restoration budget");
  const inv = (
    await pool.query<{ scope: Scope; material_ids: string[] }>(
      "SELECT scope,material_ids FROM investigations WHERE id=$1",
      [investigationId],
    )
  ).rows[0];
  if (!inv || !inv.material_ids.includes(ref.materialId))
    return { status: "invalidated" };
  const raw = (
    await pool.query(
      "SELECT deleted,revision,hash FROM materials WHERE id=$1",
      [ref.materialId],
    )
  ).rows[0];
  if (!raw) return { status: "not_found" };
  if (raw.deleted || raw.revision !== ref.revision || raw.hash !== ref.hash)
    return { status: "invalidated" };
  const material = await store.get(ref.materialId);
  if (!compatibleMaterial(material, inv.scope))
    return { status: "invalidated" };
  const text = await store.readEvidence(ref);
  const estimatedTokens = Buffer.byteLength(
    JSON.stringify({ text, ref }),
    "utf8",
  );
  if (estimatedTokens > maxTokens)
    return { status: "budget_exceeded", estimatedTokens };
  return {
    status: "restored",
    text,
    ref,
    estimatedTokens,
    estimateKind: "domain-utf8-byte-estimate",
  };
}
