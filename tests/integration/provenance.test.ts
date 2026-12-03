import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { test, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { MaterialStore } from "../../packages/investigation/src/materials/store";
import { InvestigationService } from "../../packages/investigation/src/investigation/service";
import { ProvenanceReader } from "../../packages/investigation/src/report/provenance";
const pool = new Pool({
  connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
});
const scope = {
  project: "fixture",
  environment: "test",
  version: "v1",
  revision: 1,
  timeStart: "2026-11-12T00:00:00Z",
  timeEnd: "2026-11-12T01:00:00Z",
};
let id: string, other: string;
beforeAll(async () => {
  await applyAllMigrations(pool);
});
beforeEach(async () => {
  await pool.query("TRUNCATE materials,budget_accounts CASCADE");
  const store = new MaterialStore(pool),
    m = await store.save("fixture.log", "source", scope);
  const service = new InvestigationService(pool, store, async () => {
    throw Error("unused");
  });
  id = await service.createInvestigation(scope, [m.id], {
    currency: "CNY",
    units: 1n,
  });
  other = await service.createInvestigation(scope, [m.id], {
    currency: "CNY",
    units: 1n,
  });
  for (const [sid, inv, rev] of [
    ["current", id, 1],
    ["old", id, 0],
    ["foreign", other, 1],
  ])
    await pool.query(
      "INSERT INTO investigation_sessions(session_id,investigation_id,scope_revision) VALUES($1,$2,$3)",
      [sid, inv, rev],
    );
});
afterAll(() => pool.end());
test("only current bound sessions are read; unavailable records are explicit", async () => {
  const reads: string[] = [];
  const r = await new ProvenanceReader(pool, async (sid) => {
    reads.push(sid);
    throw Error("private failure");
  }).read(id, 1);
  expect(reads).toEqual(["current"]);
  expect(r.incomplete).toBe(true);
  expect(r.sessions[0].available).toBe(false);
  expect(JSON.stringify(r)).not.toContain("private failure");
});
test("memory returned binding exposes revision/state without retracted content", async () => {
  const e = randomUUID();
  await pool.query(
    "INSERT INTO memory_experiences(id,investigation_id,report_revision,revision,status,scope,summary,evidence) VALUES($1,$2,1,1,'confirmed',$3,'private memory summary','[]')",
    [e, other, scope],
  );
  await pool.query(
    "INSERT INTO memory_consumptions(session_id,experience_id,revision) VALUES($1,$2,1)",
    ["current", e],
  );
  const reader = new ProvenanceReader(pool, async () => []);
  expect((await reader.read(id, 1)).memories[0].usable).toBe(true);
  await pool.query(
    "UPDATE memory_experiences SET status='retracted',revision=2 WHERE id=$1",
    [e],
  );
  const r = await reader.read(id, 1);
  expect(r.memories).toEqual([{ id: e, revision: 1, usable: false }]);
  expect(JSON.stringify(r)).not.toContain("private memory");
});
test("scope changes during load discard the old projection", async () => {
  const r = await new ProvenanceReader(pool, async () => {
    await pool.query(
      "UPDATE investigations SET scope=jsonb_set(scope,'{revision}','2') WHERE id=$1",
      [id],
    );
    return [
      {
        seq: 1,
        type: "tool/call",
        data: { callId: "a", name: "material_read" },
      },
    ];
  }).read(id, 1);
  expect(r.incomplete).toBe(true);
  expect(r.sessions).toEqual([]);
  expect(r.memories).toEqual([]);
});
