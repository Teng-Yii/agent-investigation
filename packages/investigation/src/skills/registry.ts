import { transaction } from "../db/transaction.js";
import type { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { parseSkillZip } from "./import.js";
export interface SkillVersion {
  id: string;
  hash: string;
  name: string;
  description: string;
  version: string;
  requiredTools: string[];
}
export class SkillRegistry {
  constructor(private readonly pool: Pool) {}
  async importSkill(zip: Uint8Array): Promise<SkillVersion> {
    const p = await parseSkillZip(zip);
    const { rows } = await this.pool.query(
      "INSERT INTO skill_versions(id,name,hash,description,version,required_tools,files) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb) ON CONFLICT(hash) DO UPDATE SET hash=EXCLUDED.hash RETURNING id",
      [
        randomUUID(),
        p.name,
        p.hash,
        p.description,
        p.version,
        JSON.stringify(p.requiredTools),
        JSON.stringify(p.files),
      ],
    );
    return {
      id: rows[0].id,
      hash: p.hash,
      name: p.name,
      description: p.description,
      version: p.version,
      requiredTools: p.requiredTools,
    };
  }
  async enableSkill(id: string, hash: string): Promise<void> {
    if (
      !(
        await this.pool.query(
          "UPDATE skill_versions SET enabled=true WHERE id=$1 AND hash=$2",
          [id, hash],
        )
      ).rowCount
    )
      throw Error("Unknown Skill hash");
  }
  async pinSkill(investigationId: string, id: string): Promise<SkillVersion> {
    return transaction(this.pool, async (db) => {
      const inv = (
        await db.query(
          "SELECT status FROM investigations WHERE id=$1 FOR UPDATE",
          [investigationId],
        )
      ).rows[0];
      if (!inv || inv.status !== "queued")
        throw Error("Pin Skill before starting investigation");
      const row = (
        await db.query("SELECT * FROM skill_versions WHERE id=$1 AND enabled", [
          id,
        ])
      ).rows[0];
      if (!row) throw Error("Skill is disabled or missing");
      const existing = (
        await db.query(
          "SELECT * FROM investigation_skills WHERE investigation_id=$1",
          [investigationId],
        )
      ).rows[0];
      if (existing && (existing.skill_id !== id || existing.hash !== row.hash))
        throw Error("Investigation Skill is immutable");
      await db.query(
        "INSERT INTO investigation_skills(investigation_id,skill_id,hash) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
        [investigationId, id, row.hash],
      );
      return this.version(row);
    });
  }
  private version(row: any): SkillVersion {
    return {
      id: row.id,
      hash: row.hash,
      name: row.name,
      description: row.description,
      version: row.version,
      requiredTools: row.required_tools,
    };
  }
  async pinned(investigationId: string): Promise<SkillVersion | undefined> {
    const row = (
      await this.pool.query(
        "SELECT s.* FROM investigation_skills p JOIN skill_versions s ON s.id=p.skill_id AND s.hash=p.hash WHERE p.investigation_id=$1",
        [investigationId],
      )
    ).rows[0];
    return row ? this.version(row) : undefined;
  }
  async loadSkill(
    version: SkillVersion,
    reference = "SKILL.md",
  ): Promise<string> {
    const row = (
      await this.pool.query(
        "SELECT files FROM skill_versions WHERE id=$1 AND hash=$2",
        [version.id, version.hash],
      )
    ).rows[0];
    if (!row || !Object.hasOwn(row.files, reference))
      throw Error("Skill file unavailable");
    return row.files[reference];
  }
  async list(): Promise<unknown[]> {
    return (
      await this.pool.query(
        "SELECT id,name,description,version,hash,enabled FROM skill_versions ORDER BY created_at DESC",
      )
    ).rows;
  }
}
