import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { createMemoryTools } from "../../packages/investigation/src/memory/tools";
import { MemoryDependencies } from "../../packages/investigation/src/memory/dependencies";
import { ExperienceConflict } from "../../packages/investigation/src/memory/version";
import { beforeAll, beforeEach, afterAll, test, expect } from "vitest";
import { Pool } from "pg";
import { ExperienceStore } from "../../packages/investigation/src/memory/experience";
import { MemoryIndexWorker } from "../../packages/investigation/src/memory/index-worker";
import { MaterialStore } from "../../packages/investigation/src/materials/store";
import { InvestigationService } from "../../packages/investigation/src/investigation/service";
import { TaskBoard } from "../../packages/investigation/src/tasks/board";
const pool = new Pool({
    connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
  }),
  materials = new MaterialStore(pool),
  memory = new ExperienceStore(pool),
  index = new MemoryIndexWorker(pool);
const scope = {
  project: "fixture",
  environment: "test",
  version: "v42",
  timeStart: "2026-11-11T00:00:00Z",
  timeEnd: "2026-11-11T01:00:00Z",
  revision: 1,
};
let inv: string, materialId: string;
async function completed() {
  const item = await materials.save(
    "app.log",
    "timeout while waiting for connection",
    scope,
  );
  materialId = item.id;
  const service = new InvestigationService(pool, materials, async () => ({
    facts: [
      { text: "timeout while waiting for connection", evidence: [item.ref] },
    ],
    hypotheses: [],
    conflicts: [],
    missing: [],
    nextChecks: [],
  }));
  const id = await service.createInvestigation(scope, [item.id], {
    currency: "CNY",
    units: 10000n,
  });
  await service.run(id);
  return id;
}
beforeAll(async () => {
  await applyAllMigrations(pool);
});
beforeEach(async () => {
  await pool.query("TRUNCATE materials,budget_accounts CASCADE");
  inv = await completed();
});
afterAll(() => pool.end());
test("draft observations never become searchable confirmed knowledge automatically", async () => {
  const id = await memory.draftExperience(inv);
  await index.process(id);
  expect(await memory.searchExperience(scope, "timeout")).toEqual([]);
});
test("confirmation is scoped and historical knowledge can apply in a later time window", async () => {
  const id = await memory.draftExperience(inv);
  await memory.confirmExperience(id, 1, {
    actor: "fixture-user",
    verifiedOutcome: "Confirmed timeout due to connection waiting in fixture",
  });
  await index.process(id);
  expect(
    await memory.searchExperience(
      {
        ...scope,
        timeStart: "2026-11-12T00:00:00Z",
        timeEnd: "2026-11-12T01:00:00Z",
      },
      "timeout",
    ),
  ).toHaveLength(1);
  expect(
    await memory.searchExperience(
      { ...scope, environment: "production" },
      "timeout",
    ),
  ).toHaveLength(0);
  const later = { ...scope, version: "v43" };
  const hits = await memory.searchExperience(later, "timeout");
  expect(hits).toHaveLength(1);
  expect(hits[0]).toMatchObject({
    historical: true,
    applicability: {
      project: "fixture",
      environment: "test",
      version: "v42",
      currentVersion: "v43",
      versionCompatibility: "requires_verification",
    },
  });
  expect(await memory.readExperience(later, id, 2)).toMatchObject({
    historical: true,
    applicability: hits[0].applicability,
  });
  const { validateReport } = await import(
    "../../packages/investigation/src/report/validate"
  );
  const currentEvidence = await validateReport(
    {
      facts: [
        {
          text: "Historical source does not prove this incident",
          evidence: hits[0].evidenceRefs,
        },
      ],
      hypotheses: [],
      conflicts: [],
      missing: [],
      nextChecks: [],
    },
    later,
    materials,
    [materialId],
  );
  expect(currentEvidence.valid).toBe(false);
  expect(currentEvidence.errors).toContain(
    "Evidence environment/version/time mismatch",
  );
  expect(
    await memory.searchExperience({ ...later, project: "another" }, "timeout"),
  ).toEqual([]);
  await expect(
    memory.readExperience({ ...later, environment: "production" }, id, 2),
  ).rejects.toThrow("unavailable");
  const same = await memory.searchExperience(scope, "timeout");
  expect(same[0].applicability).toMatchObject({
    currentVersion: "v42",
    versionCompatibility: "same_version",
  });
});
test("retraction takes effect before asynchronous index cleanup", async () => {
  const id = await memory.draftExperience(inv);
  await memory.confirmExperience(id, 1, {
    actor: "fixture-user",
    verifiedOutcome: "timeout confirmed",
  });
  await index.process(id);
  await memory.retractExperience(id, 2, "fixture correction");
  expect(await memory.searchExperience(scope, "timeout")).toHaveLength(0);
  await index.process(id);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM memory_index WHERE experience_id=$1",
        [id],
      )
    ).rows[0].n,
  ).toBe(0);
});
test("stale index jobs read the latest revision instead of restoring old truth", async () => {
  const id = await memory.draftExperience(inv);
  await memory.confirmExperience(id, 1, {
    actor: "fixture-user",
    verifiedOutcome: "timeout confirmed",
  });
  await index.process(id, 1);
  expect(
    (
      await pool.query(
        "SELECT revision FROM memory_index WHERE experience_id=$1",
        [id],
      )
    ).rows[0].revision,
  ).toBe(2);
  await memory.retractExperience(id, 2, "wrong cause");
  await index.process(id, 2);
  expect(await memory.searchExperience(scope, "timeout")).toHaveLength(0);
});
test("confirmation with stale revision cannot overwrite a newer decision", async () => {
  const id = await memory.draftExperience(inv);
  await memory.confirmExperience(id, 1, {
    actor: "fixture-user",
    verifiedOutcome: "timeout confirmed",
  });
  await expect(
    memory.confirmExperience(id, 1, {
      actor: "fixture-user",
      verifiedOutcome: "different cause",
    }),
  ).rejects.toBeInstanceOf(ExperienceConflict);
});
test("corrected source scope invalidates lookup even if old index rows remain", async () => {
  const id = await memory.draftExperience(inv);
  await memory.confirmExperience(id, 1, {
    actor: "fixture-user",
    verifiedOutcome: "timeout confirmed",
  });
  await index.process(id);
  await new TaskBoard(pool).reviseScope(inv, {
    ...scope,
    environment: "production",
    revision: 2,
  });
  expect(await memory.searchExperience(scope, "timeout")).toHaveLength(0);
});
test("unavailable source cannot be used as evidence or recalled through old memory index", async () => {
  const id = await memory.draftExperience(inv);
  await memory.confirmExperience(id, 1, {
    actor: "fixture-user",
    verifiedOutcome: "timeout confirmed",
  });
  await index.process(id);
  await pool.query("UPDATE materials SET deleted=true WHERE id=$1", [
    materialId,
  ]);
  expect(await memory.searchExperience(scope, "timeout")).toHaveLength(0);
  await expect(materials.get(materialId)).rejects.toThrow("unavailable");
});
test("failed indexing remains pending while an independent record can complete", async () => {
  const bad = await memory.draftExperience(inv);
  await memory.confirmExperience(bad, 1, {
    actor: "fixture-user",
    verifiedOutcome: "timeout one",
  });
  const good = await memory.draftExperience(await completed());
  await memory.confirmExperience(good, 1, {
    actor: "fixture-user",
    verifiedOutcome: "timeout two",
  });
  await pool.query("CREATE TABLE memory_test_failures(id uuid PRIMARY KEY)");
  await pool.query("INSERT INTO memory_test_failures VALUES($1)", [bad]);
  await pool.query(
    "CREATE FUNCTION memory_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF EXISTS(SELECT 1 FROM memory_test_failures WHERE id=NEW.experience_id) THEN RAISE EXCEPTION 'fixture indexing failure'; END IF; RETURN NEW; END $$",
  );
  await pool.query(
    "CREATE TRIGGER memory_test_fail_trigger BEFORE INSERT OR UPDATE ON memory_index FOR EACH ROW EXECUTE FUNCTION memory_test_fail()",
  );
  try {
    await expect(index.process(bad)).rejects.toThrow(
      "fixture indexing failure",
    );
    await index.process(good);
    expect(
      (await pool.query("SELECT experience_id FROM memory_pending")).rows.map(
        (r) => r.experience_id,
      ),
    ).toContain(bad);
  } finally {
    await pool.query("DROP TRIGGER memory_test_fail_trigger ON memory_index");
    await pool.query("DROP FUNCTION memory_test_fail()");
    await pool.query("DROP TABLE memory_test_failures");
  }
  await index.process(bad);
  expect(await memory.searchExperience(scope, "timeout")).toHaveLength(2);
});
test("captured model observations stay unverified and event replay is idempotent", async () => {
  const { ObservationStore } = await import(
    "../../packages/investigation/src/memory/observations"
  );
  const session = "fixture-session-" + inv;
  await pool.query(
    "INSERT INTO investigation_sessions(session_id,investigation_id,scope_revision,scope_snapshot) VALUES($1,$2,1,$3::jsonb)",
    [session, inv, JSON.stringify(scope)],
  );
  const observations = new ObservationStore(pool);
  const event = {
    eventId: session + ":1",
    sessionId: session,
    kind: "assistant/message",
    payload: {
      message: {
        content: [
          { type: "text", text: "Possible cause; password=fixture-secret" },
        ],
      },
    },
  };
  const first = await observations.captureObservation(event),
    second = await observations.captureObservation(event);
  expect(first).toBe(second);
  const row = (
    await pool.query(
      "SELECT state,summary FROM memory_observations WHERE id=$1",
      [first],
    )
  ).rows[0];
  expect(row.state).toBe("unverified");
  expect(row.summary).not.toContain("fixture-secret");
  expect(await memory.searchExperience(scope, "Possible")).toHaveLength(0);
});
test("withdrawal stops recall and citation but retains clearly marked audit content", async () => {
  const { MaterialWithdrawal } = await import(
    "../../packages/investigation/src/memory/withdrawal"
  );
  const id = await memory.draftExperience(inv);
  await memory.confirmExperience(id, 1, {
    actor: "fixture-user",
    verifiedOutcome: "timeout confirmed",
  });
  await index.process(id);
  let cancelled = 0;
  const withdrawal = new MaterialWithdrawal(pool, async () => {
    cancelled++;
  });
  await withdrawal.withdrawMaterial(
    materialId,
    "source withdrawn by fixture user",
  );
  await withdrawal.withdrawMaterial(materialId, "duplicate request");
  expect(await memory.searchExperience(scope, "timeout")).toHaveLength(0);
  await expect(materials.get(materialId)).rejects.toThrow("unavailable");
  const source = (
    await pool.query(
      "SELECT content,deleted,withdrawal_reason FROM materials WHERE id=$1",
      [materialId],
    )
  ).rows[0];
  expect(source.content).toContain("timeout");
  expect(source.deleted).toBe(true);
  expect(source.withdrawal_reason).toBeTruthy();
  expect(
    (
      await pool.query("SELECT status FROM memory_experiences WHERE id=$1", [
        id,
      ])
    ).rows[0].status,
  ).toBe("retracted");
  expect(cancelled).toBe(1);
});
test("confirmation and withdrawal do not deadlock or leave a recalled withdrawn source", async () => {
  const { MaterialWithdrawal } = await import(
    "../../packages/investigation/src/memory/withdrawal"
  );
  const id = await memory.draftExperience(inv);
  const results = await Promise.allSettled([
    memory.confirmExperience(id, 1, {
      actor: "fixture-user",
      verifiedOutcome: "timeout confirmed",
    }),
    new MaterialWithdrawal(pool, async () => {}).withdrawMaterial(
      materialId,
      "concurrent withdrawal",
    ),
  ]);
  expect(results[1].status).toBe("fulfilled");
  await index.process(id);
  expect(await memory.searchExperience(scope, "timeout")).toHaveLength(0);
});
test("an unavailable source session does not starve an independent capture job", async () => {
  const { ObservationCollector } = await import(
    "../../packages/investigation/src/memory/collector"
  );
  const other = await completed();
  const [bad, good] = [inv, other].sort();
  await pool.query(
    "INSERT INTO investigation_sessions(session_id,investigation_id,scope_revision) VALUES($1,$2,1)",
    ["unavailable-" + bad, bad],
  );
  const context = {
    sessionPersistence: {
      open: async () => {
        throw new Error("fixture unavailable session");
      },
    },
  };
  await new ObservationCollector(context as any, pool).drain();
  const rows = (
    await pool.query("SELECT investigation_id,status FROM memory_jobs")
  ).rows;
  expect(rows.find((r) => r.investigation_id === bad).status).toBe("failed");
  expect(rows.find((r) => r.investigation_id === good).status).toBe("done");
});
test("memory search returns a bounded index and detail reads pin the confirmed revision", async () => {
  const id = await memory.draftExperience(inv);
  const outcome = "verified ".repeat(300) + "detail-tail";
  await memory.confirmExperience(id, 1, {
    actor: "fixture-user",
    verifiedOutcome: outcome,
  });
  await index.process(id);
  const hits = await memory.searchExperience(scope, "verified");
  expect(hits[0].summary.length).toBeLessThanOrEqual(300);
  expect(JSON.stringify(hits[0]).length).toBeLessThan(2000);
  expect((await memory.readExperience(scope, id, 2)).verifiedOutcome).toBe(
    outcome,
  );
  await memory.retractExperience(id, 2, "changed");
  await expect(memory.readExperience(scope, id, 2)).rejects.toThrow(
    "unavailable",
  );
});

test("experience draft preserves hypothesis and worker-local scope labels", async () => {
  const current = (
    await pool.query("SELECT report FROM investigations WHERE id=$1", [inv])
  ).rows[0].report;
  current.hypotheses = [
    {
      ...current.facts[0],
      text: "可能为资源等待",
      origin: { role: "code", materials: ["change.diff"] },
    },
  ];
  current.withheld = [
    {
      ...current.facts[0],
      text: "WITHHELD_NOT_KNOWLEDGE",
      reason: "不足以采用",
      originalSection: "facts",
    },
  ];
  await pool.query("UPDATE investigations SET report=$2 WHERE id=$1", [
    inv,
    current,
  ]);
  const id = await memory.draftExperience(inv);
  const summary = (
    await pool.query("SELECT summary FROM memory_experiences WHERE id=$1", [id])
  ).rows[0].summary;
  expect(summary).toContain("待验证假设");
  expect(summary).toContain("code局部材料");
  expect(summary).toContain("change.diff");
  expect(summary).not.toContain("WITHHELD_NOT_KNOWLEDGE");
});

test("confirmation publishes only the verified outcome while preserving the report and draft audit", async () => {
  const report = (
    await pool.query("SELECT report FROM investigations WHERE id=$1", [inv])
  ).rows[0].report;
  report.hypotheses = [
    { ...report.facts[0], text: "UNVERIFIED_POOL_EXHAUSTION" },
  ];
  await pool.query("UPDATE investigations SET report=$2 WHERE id=$1", [
    inv,
    report,
  ]);
  const id = await memory.draftExperience(inv);
  await memory.confirmExperience(id, 1, {
    actor: "fixture-user",
    verifiedOutcome: "Verified retry recovered; password=fixture-secret",
  });
  await index.process(id);
  const confirmed = (
    await pool.query("SELECT summary FROM memory_experiences WHERE id=$1", [id])
  ).rows[0];
  expect(confirmed.summary).toContain("Verified retry recovered");
  expect(confirmed.summary).toContain("v42");
  expect(confirmed.summary).not.toContain("UNVERIFIED_POOL_EXHAUSTION");
  expect(confirmed.summary).not.toContain("fixture-secret");
  expect(
    await memory.searchExperience(scope, "UNVERIFIED_POOL_EXHAUSTION"),
  ).toEqual([]);
  expect(await memory.searchExperience(scope, "timeout")).toEqual([]);
  expect(await memory.searchExperience(scope, "Verified retry")).toHaveLength(
    1,
  );
  expect(await memory.searchExperience(scope, "v42")).toHaveLength(1);
  expect(
    (await pool.query("SELECT report FROM investigations WHERE id=$1", [inv]))
      .rows[0].report,
  ).toEqual(report);
  const draft = (
    await pool.query(
      "SELECT snapshot FROM memory_revisions WHERE experience_id=$1 AND revision=1",
      [id],
    )
  ).rows[0].snapshot;
  expect(draft.summary).toContain("UNVERIFIED_POOL_EXHAUSTION");
});

test("legacy confirmed summaries never leak unverified claims and their old indexes are repaired", async () => {
  const id = await memory.draftExperience(inv);
  await memory.confirmExperience(id, 1, {
    actor: "fixture-user",
    verifiedOutcome: "Verified recovery",
  });
  await index.process(id);
  await pool.query(
    "UPDATE memory_experiences SET summary='UNVERIFIED_LEGACY_CLAIM' WHERE id=$1",
    [id],
  );
  await pool.query(
    "UPDATE memory_index SET searchable='UNVERIFIED_LEGACY_CLAIM Verified recovery' WHERE experience_id=$1",
    [id],
  );
  const hits = await memory.searchExperience(scope, "Verified recovery");
  expect(hits[0].summary).not.toContain("UNVERIFIED_LEGACY_CLAIM");
  expect((await memory.readExperience(scope, id, 2)).summary).not.toContain(
    "UNVERIFIED_LEGACY_CLAIM",
  );
  expect((await memory.list())[0]).toMatchObject({
    summary: expect.not.stringContaining("UNVERIFIED_LEGACY_CLAIM"),
  });
  expect(
    await memory.searchExperience(scope, "UNVERIFIED_LEGACY_CLAIM"),
  ).toEqual([]);
  await index.drain();
  expect(
    await memory.searchExperience(scope, "UNVERIFIED_LEGACY_CLAIM"),
  ).toEqual([]);
  expect(
    await memory.searchExperience(scope, "Verified recovery"),
  ).toHaveLength(1);
});

test("cross-version recall still rejects changed source hashes and source versions", async () => {
  const id = await memory.draftExperience(inv);
  await memory.confirmExperience(id, 1, {
    actor: "fixture-user",
    verifiedOutcome: "timeout confirmed",
  });
  await index.process(id);
  const later = { ...scope, version: "v43" };
  expect(await memory.searchExperience(later, "timeout")).toHaveLength(1);
  await pool.query(
    "UPDATE investigations SET scope=jsonb_set(scope,'{version}','\"corrected-version\"'::jsonb) WHERE id=$1",
    [inv],
  );
  expect(await memory.searchExperience(later, "timeout")).toEqual([]);
  await expect(memory.readExperience(later, id, 2)).rejects.toThrow(
    "unavailable",
  );
  await pool.query("UPDATE investigations SET scope=$2 WHERE id=$1", [
    inv,
    scope,
  ]);
  await pool.query("UPDATE materials SET hash='changed' WHERE id=$1", [
    materialId,
  ]);
  expect(await memory.searchExperience(later, "timeout")).toEqual([]);
  await expect(memory.readExperience(later, id, 2)).rejects.toThrow(
    "unavailable",
  );
});

test("viewed confirmation cannot create a draft for a different report in the same scope", async () => {
  const { reportHash } = await import(
    "../../packages/investigation/src/memory/version"
  );
  const source = (
    await pool.query("SELECT report FROM investigations WHERE id=$1", [inv])
  ).rows[0];
  const view = {
    investigationId: inv,
    scopeRevision: 1,
    reportHash: reportHash(source.report),
    experienceId: null,
    experienceRevision: null,
  };
  await pool.query(
    "UPDATE investigations SET report=jsonb_set(report,'{missing}','[\"newly discovered gap\"]'::jsonb) WHERE id=$1",
    [inv],
  );
  await expect(memory.draftExperience(inv, view)).rejects.toThrow("版本已变化");
  expect(
    (
      await pool.query(
        "SELECT id FROM memory_experiences WHERE investigation_id=$1",
        [inv],
      )
    ).rows,
  ).toHaveLength(0);
});

test("viewed confirmation and retraction preserve explicit target and revision", async () => {
  const { reportHash } = await import(
    "../../packages/investigation/src/memory/version"
  );
  const source = (
    await pool.query("SELECT report FROM investigations WHERE id=$1", [inv])
  ).rows[0];
  const empty = {
    investigationId: inv,
    scopeRevision: 1,
    reportHash: reportHash(source.report),
    experienceId: null,
    experienceRevision: null,
  };
  const experienceId = await memory.draftExperience(inv, empty);
  await expect(memory.draftExperience(inv, empty)).rejects.toThrow(
    "版本已变化",
  );
  const view = { ...empty, experienceId, experienceRevision: 1 };
  await memory.confirmExperience(
    experienceId,
    1,
    { actor: "fixture", verifiedOutcome: "checked source" },
    view,
  );
  await expect(
    memory.retractExperience(experienceId, 1, "old page", view),
  ).rejects.toThrow("版本已变化");
  await expect(
    memory.retractExperience(experienceId, 2, "wrong investigation", {
      ...view,
      investigationId: await completed(),
      experienceRevision: 2,
    }),
  ).rejects.toThrow("版本已变化");
  expect(
    (
      await pool.query(
        "SELECT status,revision FROM memory_experiences WHERE id=$1",
        [experienceId],
      )
    ).rows[0],
  ).toMatchObject({ status: "confirmed", revision: 2 });
  await memory.retractExperience(experienceId, 2, "reviewed current version", {
    ...view,
    experienceRevision: 2,
  });
});

test("draft cannot be confirmed after report replacement even without a web view", async () => {
  const experienceId = await memory.draftExperience(inv);
  await pool.query(
    "UPDATE investigations SET report=jsonb_set(report,'{missing}','[\"changed gap\"]'::jsonb) WHERE id=$1",
    [inv],
  );
  await expect(
    memory.confirmExperience(experienceId, 1, {
      actor: "fixture",
      verifiedOutcome: "old report",
    }),
  ).rejects.toThrow("版本已变化");
  expect(
    (
      await pool.query(
        "SELECT status,revision FROM memory_experiences WHERE id=$1",
        [experienceId],
      )
    ).rows[0],
  ).toMatchObject({ status: "draft", revision: 1 });
});

test("recent memory discovers cross-version confirmed outcomes without changing literal search", async () => {
  const id = await memory.draftExperience(inv);
  await memory.confirmExperience(id, 1, {
    actor: "fixture-user",
    verifiedOutcome: "已核实连接等待，调整资源配置后恢复。",
  });
  await index.process(id);
  const current = { ...scope, version: "next-release" };
  expect(await memory.searchExperience(current, "connection timeout")).toEqual(
    [],
  );
  const recent = createMemoryTools(memory, current).find(
    (t) => t.name === "memory_recent",
  );
  expect(recent).toBeDefined();
  const hits = (await recent!.execute({}, {
    signal: new AbortController().signal,
  } as any)) as any[];
  expect(hits).toHaveLength(1);
  expect(hits[0]).toMatchObject({
    id,
    revision: 2,
    historical: true,
    discovery: "recent",
    relevance: "not_evaluated",
    applicability: {
      version: "v42",
      currentVersion: "next-release",
      versionCompatibility: "requires_verification",
    },
  });
  expect(hits[0].summary).toContain("已核实连接等待");
  expect(
    (await memory.readExperience(current, id, hits[0].revision))
      .verifiedOutcome,
  ).toBe("已核实连接等待，调整资源配置后恢复。");
  expect(await memory.searchExperience(current, "connection timeout")).toEqual(
    [],
  );
});

test("recent memory bounds newest eligible outcomes without requiring asynchronous indexes", async () => {
  const ids: string[] = [];
  for (let n = 0; n < 7; n++) {
    const id = await memory.draftExperience(n === 0 ? inv : await completed());
    await memory.confirmExperience(id, 1, {
      actor: "fixture",
      verifiedOutcome: `人工核实结果 ${n}`,
    });
    await pool.query(
      "UPDATE memory_experiences SET confirmed_at=$2 WHERE id=$1",
      [id, `2026-11-10T00:00:0${n}Z`],
    );
    ids.push(id);
  }
  const draft = await memory.draftExperience(await completed());
  const hits = await memory.recentExperience(scope);
  expect(hits.map((h) => h.id)).toEqual(ids.slice(2).reverse());
  expect(hits.some((h) => h.id === draft)).toBe(false);
  expect(
    hits.every((h) => h.historical && h.relevance === "not_evaluated"),
  ).toBe(true);
  expect(
    hits.every(
      (h) =>
        h.summary.length <= 300 &&
        h.outcomePreview.length <= 300 &&
        h.evidenceRefs.length <= 3,
    ),
  ).toBe(true);
  expect(
    await memory.recentExperience({ ...scope, project: "other-project" }),
  ).toEqual([]);
  expect(
    await memory.recentExperience({ ...scope, environment: "production" }),
  ).toEqual([]);
  await expect(
    memory.recentExperience({ ...scope, project: "" }),
  ).rejects.toThrow("Invalid");
});

test.each(["retracted", "source-scope", "source-hash", "withdrawn"])(
  "recent memory rejects %s history before index cleanup",
  async (kind) => {
    const id = await memory.draftExperience(inv);
    await memory.confirmExperience(id, 1, {
      actor: "fixture",
      verifiedOutcome: "已核实恢复",
    });
    await index.process(id);
    expect(await memory.recentExperience(scope)).toHaveLength(1);
    if (kind === "retracted")
      await memory.retractExperience(id, 2, "correction");
    if (kind === "source-scope")
      await pool.query(
        "UPDATE investigations SET scope=jsonb_set(scope,'{version}','\"corrected-release\"'::jsonb) WHERE id=$1",
        [inv],
      );
    if (kind === "source-hash")
      await pool.query("UPDATE materials SET hash='changed' WHERE id=$1", [
        materialId,
      ]);
    if (kind === "withdrawn")
      await pool.query("UPDATE materials SET deleted=true WHERE id=$1", [
        materialId,
      ]);
    expect(await memory.recentExperience(scope)).toEqual([]);
    await expect(memory.readExperience(scope, id, 2)).rejects.toThrow(
      "unavailable",
    );
  },
);

test("recent memory consumption binds revision and retraction invalidates the consumer", async () => {
  const id = await memory.draftExperience(inv);
  await memory.confirmExperience(id, 1, {
    actor: "fixture",
    verifiedOutcome: "已核实恢复",
  });
  const consumer = await completed();
  const session = `recent-consumer-${consumer}`;
  await pool.query(
    "INSERT INTO investigation_sessions(session_id,investigation_id,scope_revision,scope_snapshot) VALUES($1,$2,1,$3::jsonb)",
    [session, consumer, JSON.stringify(scope)],
  );
  const deps = new MemoryDependencies(pool);
  const tool = createMemoryTools(memory, scope, (hits) =>
    deps.record(session, hits),
  ).find((t) => t.name === "memory_recent");
  expect(tool).toBeDefined();
  await tool!.execute({}, { signal: new AbortController().signal } as any);
  expect(
    (
      await pool.query(
        "SELECT experience_id,revision FROM memory_consumptions WHERE session_id=$1",
        [session],
      )
    ).rows,
  ).toEqual([{ experience_id: id, revision: 2 }]);
  expect(await deps.invalid(consumer)).toBe(false);
  await memory.retractExperience(id, 2, "correction");
  expect(await deps.invalid(consumer)).toBe(true);
  await expect(memory.readExperience(scope, id, 2)).rejects.toThrow(
    "unavailable",
  );
});

test("recent memory does not return candidates retracted before consumption binds", async () => {
  const id = await memory.draftExperience(inv);
  await memory.confirmExperience(id, 1, {
    actor: "fixture",
    verifiedOutcome: "已核实恢复",
  });
  const deps = new MemoryDependencies(pool);
  const tool = createMemoryTools(memory, scope, async (hits) => {
    await memory.retractExperience(id, 2, "concurrent correction");
    await deps.record("must-not-consume", hits);
  }).find((t) => t.name === "memory_recent");
  expect(tool).toBeDefined();
  await expect(
    tool!.execute({}, { signal: new AbortController().signal } as any),
  ).rejects.toThrow("Memory changed before consumption");
  expect(
    (
      await pool.query(
        "SELECT * FROM memory_consumptions WHERE experience_id=$1",
        [id],
      )
    ).rows,
  ).toEqual([]);
});
