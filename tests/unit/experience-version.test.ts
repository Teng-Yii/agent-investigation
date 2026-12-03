import {
  reportHash,
  parseExperienceView,
  ExperienceConflict,
} from "../../packages/investigation/src/memory/version";
import { test, expect } from "vitest";
import { ExperienceStore } from "../../packages/investigation/src/memory/experience";
const scope = {
  project: "fixture",
  environment: "test",
  version: "v1",
  timeStart: "2026-11-11",
  timeEnd: "2026-11-12",
  revision: 1,
};
function fixture(sourceHash: string | null = "b".repeat(64)) {
  let updates = 0;
  const e = {
    id: "experience",
    investigation_id: "investigation",
    revision: 2,
    report_revision: 1,
    report_hash: sourceHash,
    status: "confirmed",
    scope,
    evidence: [],
  };
  const query = async (sql: string) => {
    if (sql.startsWith("UPDATE")) {
      updates++;
      return { rows: [] };
    }
    if (sql.includes("FROM investigations"))
      return {
        rows: [
          {
            id: "investigation",
            scope,
            report: { facts: [] },
            status: "completed",
            invalid: false,
          },
        ],
      };
    if (sql.includes("FROM memory_experiences")) return { rows: [e] };
    return { rows: [] };
  };
  const store = new ExperienceStore({
    query,
    connect: async () => ({ query, release() {} }),
  } as any);
  return { store, updates: () => updates };
}
const stale = {
  investigationId: "investigation",
  scopeRevision: 1,
  reportHash: "a".repeat(64),
  experienceId: "experience",
  experienceRevision: 2,
};
test("confirmation refuses the report hash from a stale viewed report", async () => {
  const { store, updates } = fixture();
  await expect(
    (store.confirmExperience as any)(
      "experience",
      2,
      { actor: "human", verifiedOutcome: "checked" },
      stale,
    ),
  ).rejects.toThrow(/changed|conflict|变化/);
  expect(updates()).toBe(0);
});
test("retraction refuses a stale view instead of retracting latest experience", async () => {
  const { store, updates } = fixture();
  await expect(
    (store.retractExperience as any)("experience", 2, "checked", stale),
  ).rejects.toThrow(/changed|conflict|变化/);
  expect(updates()).toBe(0);
});

test("legacy confirmed experience can still be explicitly withdrawn from a fresh view", async () => {
  const { store, updates } = fixture(null);
  await store.retractExperience("experience", 2, "withdraw legacy result", {
    ...stale,
    reportHash: reportHash({ facts: [] }),
  });
  expect(updates()).toBe(1);
});
test("version binding requires an explicit experience target or explicit empty target", () => {
  expect(() =>
    parseExperienceView("i", { scopeRevision: 1, reportHash: "a".repeat(64) }),
  ).toThrow(ExperienceConflict);
  expect(
    parseExperienceView("i", {
      scopeRevision: 1,
      reportHash: "a".repeat(64),
      experienceId: null,
      experienceRevision: null,
    }).experienceId,
  ).toBeNull();
});
test("report hash ignores JSON object key ordering but detects changed content", () => {
  expect(reportHash({ facts: [], missing: ["a"] })).toBe(
    reportHash({ missing: ["a"], facts: [] }),
  );
  expect(reportHash({ facts: [], missing: ["a"] })).not.toBe(
    reportHash({ facts: [], missing: ["b"] }),
  );
});
