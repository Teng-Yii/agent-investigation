import type { Pool } from "pg";
import { MaterialStore, redact } from "../materials/store.js";
import type { Material } from "../investigation/types.js";
import { transaction } from "./db.js";
import { incident, activity, changed } from "./incidents.js";
import { text, date, uuid, TeamError } from "./errors.js";
export class TeamMaterials {
  constructor(private pool: Pool) {}
  async upload(
    actor: string,
    id: string,
    input: {
      name: string;
      content: string;
      kind: Material["kind"];
      source: string;
      timeEnd: string;
    },
  ) {
    return transaction(this.pool, async (db) => {
      const row = await incident(db, actor, id, true);
      if (row.status === "closed")
        throw new TeamError("INVALID_STATE", "请先重新打开故障");
      const timeEnd = date(input.timeEnd);
      if (Date.parse(timeEnd) < row.occurred_at.getTime())
        throw new TeamError(
          "INVALID_INPUT",
          "材料结束时间不能早于故障发生时间",
        );
      const source = redact(text(input.source, "材料来源", 500));
      const result = await new MaterialStore(db).save(
        input.name,
        input.content,
        {
          project: row.project_id,
          environment: row.environment,
          version: row.version,
          timeStart: row.occurred_at.toISOString(),
          timeEnd,
          revision: 1,
        },
        input.kind,
      );
      await db.query(
        "INSERT INTO incident_materials(incident_id,material_id,uploaded_by,source) VALUES($1,$2,$3,$4)",
        [id, result.id, actor, source],
      );
      await changed(db, id);
      await activity(db, actor, id, "material.uploaded", {
        id: result.id,
        name: redact(input.name),
        source,
      });
      return result;
    });
  }
  async read(actor: string, id: string, materialId: string) {
    await incident(this.pool, actor, id);
    if (
      !(
        await this.pool.query(
          "SELECT 1 FROM incident_materials WHERE incident_id=$1 AND material_id=$2",
          [id, uuid(materialId)],
        )
      ).rowCount
    )
      throw new TeamError("NOT_FOUND", "材料不属于此故障");
    return new MaterialStore(this.pool).get(materialId);
  }
}
