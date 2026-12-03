import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { beforeAll, beforeEach, afterAll, test, expect } from "vitest";
import { Pool } from "pg";
import { InvestigationContext } from "../../packages/investigation/src/context/policy";
import { MaterialStore } from "../../packages/investigation/src/materials/store";
import { InvestigationService } from "../../packages/investigation/src/investigation/service";
import { TaskBoard } from "../../packages/investigation/src/tasks/board";
const pool = new Pool({
    connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
  }),
  store = new MaterialStore(pool);
const scope = {
  project: "fixture",
  environment: "test",
  version: "v42",
  timeStart: "2026-11-11T00:00:00Z",
  timeEnd: "2026-11-11T01:00:00Z",
  revision: 1,
};
let inv: string, item: Awaited<ReturnType<MaterialStore["save"]>>;
beforeAll(async () => {
  await applyAllMigrations(pool);
});
beforeEach(async () => {
  await pool.query("TRUNCATE materials,budget_accounts CASCADE");
  item = await store.save("critical.log", "critical evidence marker", scope);
  inv = await new InvestigationService(pool, store, async () => {
    throw new Error("unused");
  }).createInvestigation(
    scope,
    [item.id],
    { currency: "CNY", units: 100000n },
    "PINNED_GOAL: explain timeout; never modify systems",
  );
});
afterAll(() => pool.end());
test("goal scope and pinned evidence remain protected in the context view", async () => {
  const view = await new InvestigationContext(pool, store, inv).prepareContext(
    null,
    { mode: "native", maxInputTokens: 5000, protectedEvidenceIds: [item.id] },
  );
  expect(view.protectedText).toContain("PINNED_GOAL");
  expect(view.protectedText).toContain("v42");
  expect(view.protectedText).toContain("critical evidence marker");
  expect(view.estimateKind).toBe("domain-utf8-byte-estimate");
});
test("older revision observations are never reintroduced as current context", async () => {
  await pool.query(
    "INSERT INTO memory_observations(id,investigation_id,session_id,source_event,source_hash,scope_revision,kind,summary,active) VALUES(gen_random_uuid(),$1,'old','old-event','hash',1,'assistant/message','STALE_SUMMARY',true)",
    [inv],
  );
  await new TaskBoard(pool).reviseScope(inv, { ...scope, revision: 2 });
  const view = await new InvestigationContext(pool, store, inv).prepareContext(
    null,
    { mode: "billion", maxInputTokens: 5000, protectedEvidenceIds: [] },
  );
  expect(JSON.stringify(view)).not.toContain("STALE_SUMMARY");
});
test("optional previews are reduced before pinned evidence or goals", async () => {
  const ids = [item.id];
  for (let i = 0; i < 10; i++)
    ids.push(
      (await store.save("large-" + i + ".log", "x".repeat(3000), scope)).id,
    );
  await pool.query(
    "UPDATE investigations SET material_ids=$2::uuid[] WHERE id=$1",
    [inv, ids],
  );
  const view = await new InvestigationContext(pool, store, inv).prepareContext(
    null,
    { mode: "native", maxInputTokens: 8000, protectedEvidenceIds: [item.id] },
  );
  expect(view.omittedPreviewIds.length).toBeGreaterThan(0);
  expect(view.estimatedTokens).toBeLessThanOrEqual(8000);
  expect(view.protectedText).toContain("critical evidence marker");
});
test("a budget too small for protected fields fails instead of silently dropping them", async () => {
  await expect(
    new InvestigationContext(pool, store, inv).prepareContext(null, {
      mode: "native",
      maxInputTokens: 10,
      protectedEvidenceIds: [item.id],
    }),
  ).rejects.toThrow("Context budget");
});
test("evidence restoration distinguishes quota, withdrawal and missing originals", async () => {
  const context = new InvestigationContext(pool, store, inv);
  expect((await context.restoreEvidence(item.ref, 1)).status).toBe(
    "budget_exceeded",
  );
  const restored = await context.restoreEvidence(item.ref, 5000);
  expect(restored.status).toBe("restored");
  if (restored.status === "restored")
    expect(restored.text).toBe("critical evidence marker");
  await pool.query("UPDATE materials SET deleted=true WHERE id=$1", [item.id]);
  expect((await context.restoreEvidence(item.ref, 5000)).status).toBe(
    "invalidated",
  );
  await pool.query("DELETE FROM materials WHERE id=$1", [item.id]);
  expect((await context.restoreEvidence(item.ref, 5000)).status).toBe(
    "not_found",
  );
});
test("restoration cannot use an unselected source even if its id is known", async () => {
  const other = await store.save("other.log", "unselected", scope);
  expect(
    (
      await new InvestigationContext(pool, store, inv).restoreEvidence(
        other.ref,
        5000,
      )
    ).status,
  ).toBe("invalidated");
});

test("full length and truncation are derived from source, not supplied metadata", async () => {
  const long = await store.save("long.log", "line\n".repeat(210), scope);
  const id = await new InvestigationService(pool, store, async () => {
    throw Error("unused");
  }).createInvestigation(
    scope,
    [long.id],
    { currency: "CNY", units: 100000n },
    "核对全文",
  );
  const context = new InvestigationContext(pool, store, id);
  const view = await context.prepareInput(
    {
      id,
      scope,
      materials: [
        {
          id: long.id,
          name: "long.log",
          ref: long.ref,
          preview: "forged",
          lineCount: 200,
          previewTruncated: false,
        },
      ],
    },
    { mode: "native", maxInputTokens: 10000, protectedEvidenceIds: [] },
  );
  expect(view.input.materials[0].lineCount).toBe(211);
  expect(view.input.materials[0].ref.endLine).toBe(200);
  expect(view.input.materials[0].previewTruncated).toBe(true);
  expect(view.input.materials[0].preview).not.toContain("forged");
});
