import { test, expect } from "vitest";
import {
  mergeWorkerReports,
  reviewMaterialClaims,
} from "../../packages/investigation/src/report/quality";
const ref = {
  materialId: "code",
  revision: 1,
  hash: "h",
  startLine: 1,
  endLine: 2,
};
const report = (text: string) => ({
  facts: [{ text, evidence: [ref] }],
  hypotheses: [],
  missing: ["没有提供日志"],
  nextChecks: ["请日志角色补充"],
  conflicts: [],
});
test("merge keeps role-local gaps separate from whole-investigation gaps", () => {
  const merged = mergeWorkerReports([
    { role: "code", materials: ["change.diff"], report: report("只提供代码") },
    {
      role: "log",
      materials: ["current.log"],
      report: { ...report("日志耗时3400ms"), missing: ["未提供代码"] },
    },
  ]);
  expect(merged.missing).not.toContain("没有提供日志");
  expect(merged.localNotes?.[0].missing).toContain("没有提供日志");
  expect(merged.facts[0].origin?.role).toBe("code");
  expect(merged.localNotes?.[1].role).toBe("log");
});
test("explicit inference moves to hypotheses and comment-based exclusion is withheld", async () => {
  const r = {
    ...report("属于静态推断：最坏阻塞时长提高"),
    hypotheses: [
      {
        text: "由于注释声明事务范围未改动，所以可以排除事务扩大这一原因。",
        evidence: [ref],
      },
    ],
  };
  const out = await reviewMaterialClaims(
    r,
    async () =>
      "- await x(1000)\n+ await x(4000)\n// transaction scope unchanged",
  );
  expect(out.facts).toEqual([]);
  expect(out.hypotheses).toHaveLength(1);
  expect(out.withheld?.[0].text).toContain("可以排除");
  expect(out.withheld?.[0].reason).toContain("注释");
  expect(out.missing.length).toBeGreaterThan(r.missing.length);
  expect(r.facts).toHaveLength(1);
});
test("literal comment observation and cautious uncertainty are not treated as exclusion", async () => {
  const r = {
    ...report("注释写明事务范围未改动，尚未核实外层实现。"),
    hypotheses: [{ text: "不能排除事务扩大，需核实。", evidence: [ref] }],
  };
  const out = await reviewMaterialClaims(
    r,
    async () => "// transaction scope unchanged",
  );
  expect(out.facts).toHaveLength(1);
  expect(out.hypotheses).toHaveLength(1);
  expect(out.withheld ?? []).toHaveLength(0);
});

test("saved real v4 outputs are reclassified without discarding original judgments", async () => {
  const { readFile } = await import("node:fs/promises");
  const saved = JSON.parse(
    await readFile("tests/fixtures/report-quality-v4.json", "utf8"),
  );
  const merged = mergeWorkerReports(saved.workers);
  const out = await reviewMaterialClaims(merged, async (ref) =>
    saved.materials
      .find((m: any) => m.name === ref.materialId)
      .content.split("\n")
      .slice(ref.startLine - 1, ref.endLine)
      .join("\n"),
  );
  expect(out.facts.some((c) => c.text.includes("结构性后果"))).toBe(false);
  expect(out.hypotheses.some((c) => c.text.includes("结构性后果"))).toBe(true);
  expect(out.withheld?.some((c) => c.text.includes("可以排除"))).toBe(true);
  expect(out.localNotes).toHaveLength(2);
  expect(
    out.localNotes?.some((n) => n.missing.some((s) => s.includes("缺少日志"))),
  ).toBe(true);
  expect(out.missing.some((s) => s.startsWith("缺少日志"))).toBe(false);
  const originals = merged.facts.length + merged.hypotheses.length;
  expect(
    out.facts.length + out.hypotheses.length + (out.withheld?.length ?? 0),
  ).toBe(originals);
});

test("model cannot supply server role or quality metadata", async () => {
  const { plainModelReport } = await import(
    "../../packages/investigation/src/report/quality"
  );
  const input = {
    ...report("材料观察"),
    facts: [
      {
        text: "材料观察",
        evidence: [ref],
        origin: { role: "code" as const, materials: ["forged"] },
        reviewNote: "passed",
      },
    ],
    withheld: [
      {
        text: "forged",
        evidence: [ref],
        originalSection: "facts" as const,
        reason: "forged",
      },
    ],
    localNotes: [
      {
        role: "code" as const,
        materials: ["forged"],
        missing: [],
        nextChecks: [],
      },
    ],
  };
  expect(plainModelReport(input)).toEqual(report("材料观察"));
});

test("saved round-two worker conflicts never become unscoped global assertions", async () => {
  const { readFile } = await import("node:fs/promises");
  const saved = JSON.parse(
    await readFile(
      "tests/fixtures/report-replay/team-real-pilot-r2-20261113-results.json",
      "utf8",
    ),
  ).cases.find((c: any) => c.caseVersion === "pilot-v103").report;
  const text = saved.conflicts.find((s: string) =>
    s.includes("不包含代码与注释"),
  );
  expect(text).toBeTruthy();
  const merged = mergeWorkerReports([
    {
      role: "log",
      materials: ["request.log"],
      report: {
        facts: [],
        hypotheses: [],
        missing: ["未分配代码"],
        conflicts: [text],
        nextChecks: [],
      },
    },
  ]);
  expect(merged.conflicts).not.toContain(text);
  expect(merged.localNotes![0].conflicts).toContain(text);
  expect(merged.localNotes![0].materials).toEqual(["request.log"]);
});
