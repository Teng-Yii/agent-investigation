import type { Report } from "../../packages/investigation/src/investigation/types";
import {
  reportStructureErrors,
  REPORT_SCHEMA,
} from "../../packages/investigation/src/report/contract";
import { beforeAll, afterAll, test, expect } from "vitest";
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { DeepSeekHarness } from "@deepseek-ai/dsh-sdk-client";
import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { MaterialStore } from "../../packages/investigation/src/materials/store";
import { InvestigationService } from "../../packages/investigation/src/investigation/service";
const schema = "citation_" + randomUUID().replaceAll("-", "");
const admin = new Pool({
  connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
});
const pool = new Pool({
  connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
  options: `-c search_path=${schema},public`,
});
beforeAll(async () => {
  await admin.query(`CREATE SCHEMA ${schema}`);
  await applyAllMigrations(pool);
});
afterAll(async () => {
  await pool.end();
  await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  await admin.end();
});
async function run(
  mode: string,
  recorded?: {
    draft?: Report;
    markdown?: string;
    materials?: {
      id: string;
      name: string;
      content: string;
      kind: "document";
    }[];
    review: Partial<Report>;
  },
) {
  const raw = JSON.parse(
    await readFile(
      "tests/fixtures/report-replay/agent-led-real-validation-20261117-results.json",
      "utf8",
    ),
  ).stages.find((s: any) => s.stage === "R1-A");
  const originals =
    recorded?.materials ??
    JSON.parse(
      await readFile(
        "tests/fixtures/report-replay/agent-led-real-validation-20261117-cases.json",
        "utf8",
      ),
    ).cases.find((c: any) => c.id === "R1").initialMaterials;
  const scope = {
    project: "citation-" + randomUUID(),
    environment: "acceptance",
    version: "pilot-v102",
    timeStart: "2026-11-13T02:00:00Z",
    timeEnd: "2026-11-13T03:00:00Z",
    revision: 1,
  };
  const store = new MaterialStore(pool),
    files = [];
  for (const m of originals)
    files.push(await store.save(m.name, m.content, scope, m.kind));
  // The replay database allocates fresh material IDs for the same frozen content.
  const rebind = (report: Partial<Report>) =>
    JSON.parse(JSON.stringify(report), (_, value) => {
      if (!value?.materialId) return value;
      const file = files.find((f) => f.ref.hash === value.hash);
      if (!file) throw Error("Unknown material hash in R1 fixture");
      return { ...value, materialId: file.id };
    });
  const draft = rebind(
    recorded?.draft ?? recorded?.review ?? raw.result.report,
  );
  const corrected = recorded ? rebind(recorded.review) : structuredClone(draft);
  if (!recorded)
    corrected.hypotheses[1].evidence.push({
      ...files[1].ref,
      startLine: 2,
      endLine: 3,
    });
  if (mode === "complete")
    draft.hypotheses[1].evidence = structuredClone(
      corrected.hypotheses[1].evidence,
    );
  const parent = "citation-parent-" + randomUUID();
  await pool.query(
    "INSERT INTO budget_accounts(id,currency,unit_scale,limit_units,max_calls) VALUES($1,'CNY',6,1000000,$2)",
    [parent, mode === "call-limit" ? 1 : 12],
  );
  const service = new InvestigationService(pool, store, async () => {
    throw Error("unused");
  });
  const id = await service.createInvestigation(
    scope,
    files.map((f) => f.id),
    { currency: "CNY", units: mode === "budget" ? 5667n : 100000n },
    "核对连接池等待候选",
    { experimentId: parent },
  );
  const dir = await mkdtemp(join(tmpdir(), "citation-review-"));
  const patch = join(dir, "patch.yml"),
    input = join(dir, "input.json"),
    result = join(dir, "result.json"),
    trace = join(dir, "requests.jsonl");
  let markdown = recorded?.markdown;
  for (const [index, original] of (recorded?.materials ?? []).entries())
    markdown = markdown?.replaceAll(original.id, files[index].id);
  await writeFile(
    input,
    JSON.stringify({ id, mode, draft, corrected, markdown }),
  );
  await writeFile(
    patch,
    "- insert:\n    - id: citation-review-fixture\n      name: " +
      JSON.stringify(resolve("tests/support/citation-review-plugin.mjs")) +
      "\n",
  );
  const harness = new DeepSeekHarness({
    profile: "sdk-minimal",
    dshHome: join(dir, "home"),
    processCwd: dir,
    patches: [resolve("profiles/investigation.patch.yml"), patch],
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      CITATION_SCHEMA: schema,
      CITATION_INPUT: input,
      CITATION_RESULT: result,
      CITATION_TRACE: trace,
    },
    initializeTimeoutMs: 15000,
    requestTimeoutMs: 15000,
  });
  try {
    await harness.start();
    let out;
    for (let i = 0; i < 400; i++) {
      try {
        out = JSON.parse(await readFile(result, "utf8"));
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(out).toBeDefined();
    expect(out.error).toBeUndefined();
    const requests = (await readFile(trace, "utf8"))
      .trim()
      .split("\n")
      .map(JSON.parse);
    const attempts = (
      await pool.query(
        "SELECT status,actual_units FROM budget_attempts WHERE account_id=$1 ORDER BY created_at",
        [id],
      )
    ).rows;
    return { out, requests, attempts, draft, corrected, files };
  } finally {
    await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
}
test("R1 draft is reviewed by the same metered Agent with exact per-claim excerpts; returned references are not auto-filled", async () => {
  const { out, requests, attempts, draft, files } = await run("repair");
  expect(requests).toHaveLength(2);
  expect(new Set(requests.map((r) => r.sessionId)).size).toBe(1);
  const prompt = requests[1].messages
    .flatMap((m: any) => m.content ?? [])
    .find(
      (b: any) =>
        b.type === "text" && b.text.startsWith("CITATION_REVIEW_V1\n"),
    ).text;
  const payload = JSON.parse(prompt.split("\nCITATION_REVIEW_INPUT=")[1]);
  expect(payload.draft.hypotheses[1]).toEqual(draft.hypotheses[1]);
  const binding = payload.bindings.find((b: any) => b.path === "/hypotheses/1");
  expect(binding.sources).toHaveLength(1);
  expect(payload.sources[binding.sources[0]].text).toBe(
    "- pool.max = 20\n+ pool.max = 2\n// Deployment status must be verified from runtime evidence.",
  );
  expect(
    out.result.report.hypotheses[1].evidence.map((r: any) => r.materialId),
  ).toEqual(files.map((f) => f.id));
  expect(attempts.map((a) => a.status)).toEqual(["settled", "settled"]);
  expect(out.result.cost.settled).toBe("32");
  expect(out.recovered.report.hypotheses[1].evidence).toHaveLength(2);
  const originals = out.events.filter(
    (e: any) => e.type === "assistant/message",
  );
  expect(originals).toHaveLength(2);
  expect(
    JSON.parse(originals[0].data.message.content[0].text).hypotheses[1]
      .evidence,
  ).toHaveLength(1);
});
test("complete references are kept unchanged and a review never starts a third report attempt", async () => {
  const { out, requests, corrected } = await run("complete");
  expect(requests).toHaveLength(2);
  expect(out.result.report.hypotheses[1]).toEqual(corrected.hypotheses[1]);
});
test("Agent can remove an unsupported judgment and preserve an explicit evidence gap", async () => {
  const { out, requests } = await run("missing");
  expect(requests).toHaveLength(2);
  expect(out.result.report.hypotheses).toEqual([]);
  expect(out.result.report.missing).toContain(
    "缺少支撑该假设的独立观测，保留待核查",
  );
  expect(out.result.status).toBe("partial");
});
test.each(["budget", "call-limit"])(
  "%s blocks self-review without losing the draft or issuing another request",
  async (mode) => {
    const { out, requests, draft, attempts } = await run(mode);
    expect(requests).toHaveLength(1);
    expect(attempts).toHaveLength(1);
    expect(out.result.report.hypotheses).toEqual(draft.hypotheses);
    expect(out.result.report.missing.join(" ")).toContain("引用自检未完成");
    expect(out.recovered.report.missing.join(" ")).toContain("引用自检未完成");
  },
);
test("invalid review output retains the validated draft as unreviewed, including on recovery", async () => {
  const { out, requests, draft } = await run("bad-review");
  expect(requests).toHaveLength(2);
  expect(out.result.report.hypotheses).toEqual(draft.hypotheses);
  expect(out.result.report.missing.join(" ")).toContain("引用自检未完成");
  expect(out.recovered.report.hypotheses).toEqual(draft.hypotheses);
  expect(out.recovered.report.missing.join(" ")).toContain("引用自检未完成");
});
test("format repair consumes the same second attempt and cannot silently claim a citation review", async () => {
  const { out, requests } = await run("format-first");
  expect(requests).toHaveLength(2);
  expect(out.result.report.missing.join(" ")).toContain("引用自检未完成");
});
test("unknown review usage remains reserved and no automatic retry follows", async () => {
  const { out, requests, attempts } = await run("unknown-review");
  expect(requests).toHaveLength(2);
  expect(attempts.map((a) => a.status)).toEqual(["settled", "unknown"]);
  expect(out.result.status).toBe("paused_budget");
  expect(out.result.cost.unknown).toBe("5096");
  expect(out.result.report.missing.join(" ")).toContain("引用自检未完成");
});
test.each(["invalid-hash", "invalid-range"])(
  "saved runner recovers the original draft after valid JSON with %s",
  async (mode) => {
    const { out, requests, draft } = await run(mode);
    expect(requests).toHaveLength(2);
    expect(out.replayError).toBeUndefined();
    expect(out.result.report.hypotheses).toEqual(draft.hypotheses);
    expect(out.replay.hypotheses).toEqual(draft.hypotheses);
    expect(out.replay.missing.join(" ")).toContain("引用自检未完成");
  },
);

test("R1 self-review distinguishes report actions from review actions and rejects the recorded omission without retry", async () => {
  const recorded = JSON.parse(
    await readFile("tests/fixtures/citation-review/r1-20261118.json", "utf8"),
  );
  expect(reportStructureErrors(recorded.draft)).toEqual([]);
  expect(recorded.review.hypothesisReviews[0].nextCheck).toEqual(
    expect.any(String),
  );
  expect(reportStructureErrors(recorded.review)).toEqual([
    "/nextChecks: required",
  ]);
  const { out, requests, attempts, draft, corrected } = await run(
    "recorded-next-checks",
    recorded,
  );
  expect(requests).toHaveLength(2);
  expect(attempts.map((a) => a.status)).toEqual(["settled", "settled"]);
  const responses = out.events
    .filter((e: any) => e.type === "assistant/message")
    .map((e: any) => JSON.parse(e.data.message.content[0].text));
  expect(responses).toEqual([draft, corrected]);
  for (const report of [out.result.report, out.recovered.report]) {
    expect(report.facts).toEqual(draft.facts);
    expect(report.nextChecks).toEqual(draft.nextChecks);
    expect(report.missing.join(" ")).toContain("引用自检未完成");
  }
  const packet = requests[1].messages
    .flatMap((m: any) => m.content ?? [])
    .find(
      (b: any) =>
        b.type === "text" && b.text.startsWith("CITATION_REVIEW_V1\n"),
    ).text;
  const instruction = packet.split("OUTPUT_SCHEMA=")[0];
  expect(instruction).toContain(REPORT_SCHEMA.required.join("、"));
  expect(instruction).toMatch(/顶层 nextChecks.{0,60}字符串数组/);
  expect(instruction).toContain("hypothesisReviews[].nextCheck");
});

async function recordedClassification() {
  return JSON.parse(
    await readFile(
      "tests/fixtures/citation-review/r1-classification-20261118.json",
      "utf8",
    ),
  );
}

test("R1 corrects a misplaced premise and reviews each claim in the same second turn", async () => {
  const recorded = await recordedClassification();
  const { out, requests, attempts, draft, corrected } = await run(
    "recorded-classification",
    recorded,
  );
  expect(requests).toHaveLength(2);
  expect(attempts.map((a) => a.status)).toEqual(["settled", "settled"]);
  const userText = (request: any) =>
    request.messages
      .flatMap((m: any) => m.content ?? [])
      .filter((b: any) => b.type === "text")
      .map((b: any) => b.text);
  const first = userText(requests[0]).find((text: string) =>
    text.includes("OUTPUT_SCHEMA="),
  );
  const schema = JSON.parse(
    first.split("OUTPUT_SCHEMA=")[1].split("\nINVESTIGATION_INPUT=")[0],
  );
  const directions = schema.properties.hypothesisReviews.items.properties;
  expect(directions.support.items.properties.sourceKind.enum).toEqual([
    "observation",
  ]);
  expect(directions.against.items.properties.sourceKind.enum).toEqual([
    "observation",
  ]);
  expect(directions.context.items.properties.sourceKind.enum).toContain(
    "premise",
  );
  expect(directions.limitations.items.properties.sourceKind.enum).toEqual([
    "limitation",
  ]);
  const review = userText(requests[1]).find((text: string) =>
    text.startsWith("CITATION_REVIEW_V1\n"),
  );
  expect(review).toBeDefined();
  expect(review).toContain("/hypothesisReviews/1/support/0/sourceKind");
  const packet = JSON.parse(review.split("\nCITATION_REVIEW_INPUT=")[1]);
  expect(packet.draft).toEqual(draft);
  expect(packet.draft.hypothesisReviews[1].support[0].sourceKind).toBe(
    "premise",
  );
  const bound = packet.bindings
    .find((b: any) => b.path === "/hypotheses/1")
    .sources.map((i: number) => packet.sources[i].text);
  expect(bound).toEqual(
    expect.arrayContaining([
      expect.stringContaining("+ pool.max = 2"),
      expect.stringContaining("pool_waiters=18"),
    ]),
  );
  expect(out.recovered.citationDraft).toBeUndefined();
  for (const r of [out.result.report, out.recovered.report]) {
    expect(r.hypothesisReviews).toEqual(corrected.hypothesisReviews);
    expect(r.nextChecks).toEqual(corrected.nextChecks);
    expect(r.missing).toEqual(corrected.missing);
  }
});

test("failed combined review cannot fall back to the rejected classification on execution or recovery", async () => {
  const { out, requests } = await run(
    "bad-review",
    await recordedClassification(),
  );
  expect(requests).toHaveLength(2);
  expect(out.result.status).toBe("failed");
  expect(out.result.report.hypotheses).toEqual([]);
  expect(out.recovered.state).toBe("incomplete");
  expect(out.recovered.citationDraft).toBeUndefined();
});

test("a classification error plus an absent quote requires a new valid review and never falls back to the invalid draft", async () => {
  const recorded = await recordedClassification();
  recorded.draft.hypothesisReviews[1].support[0].quote =
    "absent from this diff";
  const { out, requests, corrected } = await run(
    "recorded-classification",
    recorded,
  );
  expect(requests).toHaveLength(2);
  const repair = requests[1].messages
    .flatMap((m: any) => m.content ?? [])
    .find((b: any) => b.text?.startsWith("CITATION_REVIEW_V1\n"))
    .text.split("\nCITATION_REVIEW_INPUT=")[0];
  expect(repair).toContain("/hypothesisReviews/1/support/0/quote");
  expect(repair).toContain("/hypothesisReviews/1/support/0/sourceKind");
  expect(repair).not.toContain("同一材料中逐字匹配位于");
  expect(out.recovered.citationDraft).toBeUndefined();
  for (const r of [out.recovered.report, out.result.report]) {
    expect(r.hypothesisReviews).toEqual(corrected.hypothesisReviews);
    expect(r.missing).toEqual(corrected.missing);
  }
});

test("a combined review cannot pass by removing classification from the misplaced quote", async () => {
  const recorded = await recordedClassification();
  recorded.review = structuredClone(recorded.draft);
  const misplaced = recorded.review.hypothesisReviews[1].support[0];
  delete misplaced.sourceKind;
  delete misplaced.reason;
  const { out, requests } = await run("recorded-classification", recorded);
  expect(requests).toHaveLength(2);
  expect(out.result.status).toBe("failed");
  expect(out.recovered.state).toBe("incomplete");
  expect(out.recovered.citationDraft).toBeUndefined();
});

test("a rejected classification cannot use the combined review after its request cap", async () => {
  const { out, requests, attempts } = await run(
    "call-limit",
    await recordedClassification(),
  );
  expect(requests).toHaveLength(1);
  expect(attempts).toHaveLength(1);
  expect(out.result.report.hypotheses).toEqual([]);
  expect(out.result.status).not.toBe("completed");
});

async function recordedWebContinuation() {
  return JSON.parse(
    await readFile(
      "tests/fixtures/citation-review/web-continuation-format.json",
      "utf8",
    ),
  );
}

test("format repair of the recorded Markdown supplies numbered sources for both sides of each comparison, without a third turn", async () => {
  const recorded = await recordedWebContinuation();
  // A scripted positive control. Only change reference ranges in the saved correction.
  const f = recorded.review.facts,
    h = recorded.review.hypotheses;
  f[0].evidence[0].startLine = 9;
  const range = (
    ref: (typeof f)[0]["evidence"][0],
    startLine: number,
    endLine: number,
  ) => ({ ...ref, startLine, endLine });
  const current = f[0].evidence[0],
    older = f[4].evidence[0];
  f[2].evidence = [range(current, 9, 14), range(current, 18, 21)];
  f[4].evidence = [
    range(older, 2, 2),
    range(older, 9, 15),
    range(current, 2, 2),
    range(current, 24, 29),
  ];
  h[0].evidence = [range(current, 9, 15), range(current, 24, 29)];
  h[1].evidence = [range(current, 9, 14), range(current, 18, 21)];
  h[2].evidence = [range(current, 9, 15), range(current, 24, 29)];
  const { out, requests, attempts, corrected } = await run(
    "web-format",
    recorded,
  );
  expect(requests).toHaveLength(2);
  expect(attempts.map((r) => r.status)).toEqual(["settled", "settled"]);
  const repair = requests[1].messages
    .flatMap((m: any) => m.content ?? [])
    .find(
      (b: any) =>
        b.type === "text" && b.text.startsWith("CITATION_REVIEW_V1\n"),
    );
  expect(repair).toBeDefined();
  const packet = JSON.parse(repair.text.split("\nCITATION_REVIEW_INPUT=")[1]);
  const lines = packet.sources.find(
    (s: any) => s.hash === corrected.facts[0].evidence[0].hash,
  ).lines;
  expect(lines["9"]).toContain('"r817"');
  expect(lines["13"]).toContain('"pool_acquire_ms": 2');
  expect(lines["18"]).toContain('"r819"');
  expect(lines["20"]).toContain('"pool_acquire_ms": 2800');
  for (const report of [out.result.report, out.recovered.report]) {
    expect(report.hypotheses).toEqual(corrected.hypotheses);
    expect(report.facts).toEqual(corrected.facts);
    expect(report.missing).toEqual(corrected.missing);
  }
  expect(out.recovered.citationDraft).toBeUndefined();
});
test("copying the recorded too-narrow references fails closed during format repair and recovery", async () => {
  const { out, requests } = await run(
    "web-format",
    await recordedWebContinuation(),
  );
  expect(requests).toHaveLength(2);
  expect(out.result.status).toBe("failed");
  expect(out.recovered.state).toBe("incomplete");
  expect(out.recovered.citationDraft).toBeUndefined();
});

test("Markdown format repair stays within the existing request cap and has no publishable draft", async () => {
  const { out, requests, attempts } = await run(
    "call-limit",
    await recordedWebContinuation(),
  );
  expect(requests).toHaveLength(1);
  expect(attempts).toHaveLength(1);
  expect(out.result.report.facts).toEqual([]);
  expect(out.recovered.state).toBe("incomplete");
});

async function recordedStructureFailure() {
  return JSON.parse(
    await readFile(
      "tests/fixtures/citation-review/web-continuation-structure.json",
      "utf8",
    ),
  );
}

test("the same repair reports the empty hypothesis, both misplaced quotations, relation and missing comparison anchors", async () => {
  const fixture = await recordedStructureFailure();
  const { requests, attempts, out } = await run("web-format", fixture);
  expect(requests).toHaveLength(2);
  expect(attempts.map((r) => r.status)).toEqual(["settled", "settled"]);
  const packet = requests[1].messages
    .flatMap((m: any) => m.content ?? [])
    .find(
      (b: any) =>
        b.type === "text" && b.text.startsWith("CITATION_REVIEW_V1\n"),
    );
  expect(packet).toBeDefined();
  const instructions = packet.text.split("\nCITATION_REVIEW_INPUT=")[0];
  for (const expected of [
    "/hypotheses/3/text",
    "/hypotheses/3/evidence",
    "/hypothesisReviews/1/context/0/quote",
    "10–11",
    "/hypothesisReviews/2/support/0/quote",
    "13–14",
    "/hypothesisReviews/1/context/0/sourceKind",
    "/facts/2/evidence",
    "/facts/3/evidence",
  ]) {
    expect(instructions).toContain(expected);
  }
  expect(out.result.status).toBe("failed");
  expect(out.result.report.facts).toEqual([]);
  expect(out.recovered.state).toBe("incomplete");
  expect(out.recovered.citationDraft).toBeUndefined();
});

test("a fully corrected structured continuation can publish and recover in the original two turns", async () => {
  const fixture = await recordedStructureFailure();
  const r = fixture.review;
  const f = r.facts,
    h = r.hypotheses;
  const newRef = f[0].evidence[0],
    oldRef = f[2].evidence[1];
  const span = (startLine: number, endLine: number, ref = newRef) => ({
    ...ref,
    startLine,
    endLine,
  });
  f[0].evidence.push(span(2, 3));
  f[1].evidence.push(span(9, 15), span(9, 15, oldRef));
  f[2].evidence.push(span(9, 14));
  f[3].evidence[0] = span(2, 3);
  h[0].evidence[0].startLine = 9;
  h[1].evidence.push(span(24, 28));
  const misplaced = r.hypothesisReviews[1].context.splice(0, 1)[0];
  r.hypothesisReviews[1].limitations.push({
    ...misplaced,
    ref: span(9, 11),
    sourceKind: "limitation",
    reason: "记录只显示网关状态，没有给出超时触发机制。",
  });
  r.hypothesisReviews[2].support[0].ref = span(9, 14);
  const { out, requests, corrected } = await run("web-format", fixture);
  expect(requests).toHaveLength(2);
  for (const report of [out.result.report, out.recovered.report]) {
    expect(report.facts).toEqual(corrected.facts);
    expect(report.hypothesisReviews).toEqual(corrected.hypothesisReviews);
    expect(report.missing).toEqual(corrected.missing);
  }
  expect(out.recovered.citationDraft).toBeUndefined();
});
