import { Pool } from "pg";
import { readFile } from "node:fs/promises";
import { MaterialStore } from "../../packages/investigation/dist/materials/store.js";
import { InvestigationService } from "../../packages/investigation/dist/investigation/service.js";
import { mergeWorkerReports } from "../../packages/investigation/dist/report/quality.js";
/** Replays saved synthetic model output locally. Never calls a provider. */
export async function replayQuality(
  database: "investigation_demo" | "investigation_e2e",
) {
  const pool = new Pool({
    host: "127.0.0.1",
    port: 55439,
    user: "postgres",
    database,
  });
  try {
    const saved = JSON.parse(
      await readFile("tests/fixtures/report-quality-v4.json", "utf8"),
    );
    const scope = {
      project: "offline-report-quality",
      environment: "synthetic-replay",
      version: "v42",
      revision: 1,
      timeStart: "2026-11-12T00:00:00Z",
      timeEnd: "2026-11-12T01:00:00Z",
    };
    const store = new MaterialStore(pool),
      bindings = new Map<string, any>();
    for (const m of saved.materials)
      bindings.set(m.name, await store.save(m.name, m.content, scope, m.kind));
    for (const w of saved.workers)
      for (const c of [...w.report.facts, ...w.report.hypotheses])
        for (const ref of c.evidence) {
          const m = bindings.get(ref.materialId);
          ref.materialId = m.id;
          ref.hash = m.ref.hash;
          ref.revision = m.ref.revision;
        }
    const service = new InvestigationService(pool, store, async () =>
      mergeWorkerReports(saved.workers),
    );
    const id = await service.createInvestigation(
      scope,
      [...bindings.values()].map((m) => m.id),
      { currency: "CNY", units: 100000n },
      "离线回放：已保存的真实 Flash 合成报告；本次不调用模型",
    );
    return await service.run(id);
  } finally {
    await pool.end();
  }
}
