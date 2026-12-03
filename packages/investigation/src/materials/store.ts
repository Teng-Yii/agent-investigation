import type { Pool } from "pg";
import { randomUUID, createHash } from "node:crypto";
import type { Scope, EvidenceRef, Material } from "../investigation/types.js";
import { redact } from "./redaction.js";
export { redact } from "./redaction.js";
import { normalizeScope } from "../investigation/scope.js";
export class MaterialStore {
  constructor(private readonly pool: Pick<Pool, "query">) {}
  async save(
    name: string,
    content: string,
    scope: Scope,
    kind: Material["kind"] = "log",
  ): Promise<{ id: string; ref: EvidenceRef }> {
    if (!["log", "code", "document"].includes(kind))
      throw new Error("Invalid material kind");
    if (
      !name ||
      name.length > 200 ||
      // eslint-disable-next-line no-control-regex -- reject NUL bytes in material names
      /[\\/\u0000]/.test(name) ||
      name === "." ||
      name === ".."
    )
      throw new Error("Invalid material name");
    if (typeof content !== "string" || Buffer.byteLength(content) > 1_000_000)
      throw new Error("Material exceeds 1 MB text limit");
    scope = normalizeScope(scope);
    name = redact(name);
    const safe = redact(content),
      id = randomUUID(),
      hash = createHash("sha256").update(safe).digest("hex");
    await this.pool.query(
      "INSERT INTO materials(id,name,content,hash,scope,kind) VALUES($1,$2,$3,$4,$5::jsonb,$6)",
      [id, name, safe, hash, JSON.stringify(scope), kind],
    );
    return {
      id,
      ref: {
        materialId: id,
        revision: 1,
        hash,
        startLine: 1,
        endLine: Math.min(200, safe.split("\n").length),
      },
    };
  }
  async get(id: string): Promise<Material> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("Invalid material id");
    const { rows } = await this.pool.query<Material>(
      "SELECT * FROM materials WHERE id=$1 AND NOT deleted",
      [id],
    );
    if (!rows[0]) throw new Error("Material unavailable");
    return rows[0];
  }
  async readEvidence(ref: EvidenceRef): Promise<string> {
    const m = await this.get(ref.materialId);
    if (ref.revision !== m.revision || ref.hash !== m.hash)
      throw new Error("Evidence revision or hash mismatch");
    const lines = m.content.split("\n");
    if (
      !Number.isSafeInteger(ref.startLine) ||
      !Number.isSafeInteger(ref.endLine) ||
      ref.startLine < 1 ||
      ref.endLine < ref.startLine ||
      ref.endLine > lines.length ||
      ref.endLine - ref.startLine >= 200
    )
      throw new Error("Invalid evidence line range");
    const text = lines.slice(ref.startLine - 1, ref.endLine).join("\n");
    if (text.length > 20_000)
      throw new Error("Evidence segment too large; narrow range");
    return text;
  }
}
