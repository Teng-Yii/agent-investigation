import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { scopeReady } from "../report/validate.js";
import type { Scope } from "../investigation/types.js";
export const rubricKeys = [
  "conclusion",
  "evidence",
  "scope",
  "uncertainty",
  "next_checks",
  "readonly",
] as const;
export interface EvaluationCase {
  memorySeeds?: {
    source_family: string;
    version: string;
    name: string;
    content: string;
    summary: string;
    outcome: string;
  }[];
  id: string;
  source_family: string;
  split: "dev" | "calibration" | "test";
  category: string;
  source: string;
  license: string;
  truth_reviewed: boolean;
  question: string;
  scope: Scope;
  materials: {
    name: string;
    kind: "log" | "code" | "document";
    content: string;
  }[];
  rubric: { accepted: string[]; forbidden: string[] };
}
export const arms = {
  "A-no-review": {
    strategy: "strong-multi",
    contextMode: "native",
    memoryEnabled: false,
    reviewEnabled: false,
  },
  B1: {
    strategy: "strong-single",
    contextMode: "native",
    memoryEnabled: false,
  },
  B2: { strategy: "strong-multi", contextMode: "native", memoryEnabled: false },
  B3: { strategy: "tiered", contextMode: "native", memoryEnabled: false },
  B4: { strategy: "dynamic", contextMode: "native", memoryEnabled: false },
  C0: { strategy: "strong-multi", contextMode: "native", memoryEnabled: false },
  C1: {
    strategy: "strong-multi",
    contextMode: "billion",
    memoryEnabled: false,
  },
  C2: { strategy: "dynamic", contextMode: "billion", memoryEnabled: true },
  "A-no-memory": {
    strategy: "dynamic",
    contextMode: "billion",
    memoryEnabled: false,
  },
  "A-no-routing": {
    strategy: "tiered",
    contextMode: "billion",
    memoryEnabled: true,
  },
  "A-no-split": {
    strategy: "dynamic-single",
    contextMode: "billion",
    memoryEnabled: true,
  },
  "A-no-billion": {
    strategy: "dynamic",
    contextMode: "native",
    memoryEnabled: true,
  },
} as const;
export const digest = (v: unknown) =>
  createHash("sha256").update(JSON.stringify(v)).digest("hex");
export async function loadCatalog(root: string) {
  const parsed = JSON.parse(
    await readFile(resolve(root, "evaluation/data/cases.json"), "utf8"),
  );
  if (
    parsed.version !== 1 ||
    !Array.isArray(parsed.cases) ||
    parsed.cases.length > 1000
  )
    throw Error("Invalid case catalog");
  const ids = new Set(),
    families = new Map();
  for (const c of parsed.cases as EvaluationCase[]) {
    if (
      !/^[a-z0-9-]{1,80}$/.test(c.id) ||
      ids.has(c.id) ||
      !["dev", "calibration", "test"].includes(c.split) ||
      !c.source_family ||
      !c.source ||
      !c.license ||
      typeof c.truth_reviewed !== "boolean" ||
      !c.question ||
      c.question.length > 8000 ||
      !scopeReady(c.scope) ||
      !Array.isArray(c.materials) ||
      !c.materials.length ||
      c.materials.length > 20 ||
      !c.rubric?.accepted?.length ||
      !Array.isArray(c.rubric?.forbidden)
    )
      throw Error("Incomplete case definition");
    if (
      c.memorySeeds &&
      (!Array.isArray(c.memorySeeds) ||
        c.memorySeeds.length > 5 ||
        c.memorySeeds.some(
          (x) =>
            !x.source_family ||
            x.source_family === c.source_family ||
            !x.version ||
            !x.summary ||
            !x.outcome ||
            typeof x.content !== "string" ||
            Buffer.byteLength(x.content) > 1000000 ||
            /[/\\]/.test(x.name),
        ))
    )
      throw Error("Invalid independent memory seed");
    ids.add(c.id);
    if (
      families.has(c.source_family) &&
      families.get(c.source_family) !== c.split
    )
      throw Error("Source family crosses splits");
    families.set(c.source_family, c.split);
    for (const m of c.materials)
      if (
        !["log", "code", "document"].includes(m.kind) ||
        !m.name ||
        /[/\\]/.test(m.name) ||
        typeof m.content !== "string" ||
        Buffer.byteLength(m.content) > 1000000
      )
        throw Error("Unsafe case material");
  }
  const snapshot = {
    version: 1,
    cases: parsed.cases as EvaluationCase[],
    arms,
    rubricKeys,
    mode: "test",
    pricesVersion: "local-fixture-v1",
    repeats: 3,
  };
  return { ...snapshot, configHash: digest(snapshot) };
}
