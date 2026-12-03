import { expect, test } from "vitest";
import {
  resolveWorkbenchLocation,
  rememberedProjectForEntry,
  matchesRecord,
  resolveFactCitation,
} from "../../packages/investigation/src/web/personal/report-link.js";

const personal = "aaaaaaaa-0000-0000-0000-000000000001";
const shared = "bbbbbbbb-0000-0000-0000-000000000002";
const incident = "cccccccc-0000-0000-0000-000000000003";
const run = "dddddddd-0000-0000-0000-000000000004";
const otherRun = "eeeeeeee-0000-0000-0000-000000000005";
const workspace = {
  projectId: personal,
  projects: [personal, shared].map((id) => ({ id, role: "viewer", name: id })),
  demoPeriod: null,
};
const resolve = (hash: string) =>
  resolveWorkbenchLocation(hash, workspace, personal);
const report = `#investigation/${shared}/${incident}/${run}`;

test("a fact link resolves only the stored ref from the requested revision of the exact investigation", () => {
  const position = resolve(report + "?scope=3&fact=1&ref=0").selection!
    .citation!;
  expect(position).toEqual({ scope: 3, fact: 1, ref: 0 });
  const evidence = {
    materialId: incident,
    revision: 2,
    startLine: 7,
    endLine: 8,
    hash: "a".repeat(64),
  };
  const result = {
    id: run,
    scope: { revision: 3 },
    report: { facts: [{ evidence: [] }, { evidence: [evidence] }] },
  };
  expect(resolveFactCitation(result, run, position)).toBe(evidence);
  expect(resolveFactCitation(result, otherRun, position)).toBeUndefined();
  expect(
    resolveFactCitation(result, run, { ...position, scope: 2 }),
  ).toBeUndefined();
  expect(
    resolveFactCitation(result, run, { ...position, ref: 1 }),
  ).toBeUndefined();
  expect(
    resolveFactCitation(result, run, { ...position, fact: 2 }),
  ).toBeUndefined();
  for (const invalid of [
    { hash: "" },
    { startLine: 0 },
    { endLine: 6 },
    { revision: 0 },
  ]) {
    const damaged = {
      ...result,
      report: { facts: [{ evidence: [{ ...evidence, ...invalid }] }] },
    };
    expect(
      resolveFactCitation(damaged, run, { ...position, fact: 0 }),
    ).toBeUndefined();
  }
});

test.each([
  "scope=0&fact=0&ref=0",
  "scope=1&fact=-1&ref=0",
  "scope=1&fact=1.5&ref=0",
  "scope=1&fact=0",
  "scope=1&fact=0&ref=0&ref=1",
  "scope=1&fact=0&ref=9007199254740992",
])("malformed fact address reports an explicit error (%s)", (query) => {
  expect(resolve(report + "?" + query).error).toBeTruthy();
  expect(resolve(report + "?" + query).selection).toBeUndefined();
});

test("a report link selects the named authorized project and exact run, including older runs", () => {
  const target = resolve(
    `#investigation/${shared.toUpperCase()}/${incident}/${run}`,
  );
  expect(target.projectId).toBe(shared);
  expect(target.selection).toMatchObject({ incidentId: incident, runId: run });
  const item = {
    id: incident,
    project_id: shared,
    investigations: [{ id: otherRun }, { id: run }],
  };
  expect(matchesRecord(item, shared, target.selection!)).toBe(true);
  expect(matchesRecord(item, personal, target.selection!)).toBe(false);
  expect(
    matchesRecord({ ...item, id: otherRun }, shared, target.selection!),
  ).toBe(false);
  expect(
    matchesRecord(
      { ...item, investigations: [{ id: otherRun }] },
      shared,
      target.selection!,
    ),
  ).toBe(false);
});

test.each([
  "#investigation",
  `#investigation/${shared}/${incident}`,
  `#investigation/${shared}/${incident}/%2F`,
  `#investigation/${shared}/${incident}/${run}/extra`,
  `#investigation/${otherRun}/${incident}/${run}`,
])(
  "a broken or inaccessible report link has an error and selects no record (%s)",
  (hash) => {
    const resolved = resolve(hash);
    expect(resolved.error).toBeTruthy();
    expect(resolved.selection).toBeUndefined();
  },
);

test("the homepage opens an explicitly chosen accessible project and otherwise shows the project chooser", () => {
  expect(resolveWorkbenchLocation("", workspace, null)).toEqual({
    projectId: "",
  });
  expect(resolveWorkbenchLocation("", workspace, shared)).toEqual({
    projectId: shared,
  });
  expect(resolveWorkbenchLocation("", workspace, otherRun)).toEqual({
    projectId: "",
  });
});

test("back to a bare URL restores its actor's project and a report link still takes precedence", () => {
  const state = { investigationProject: { actor: "u", id: personal } };
  const previous = rememberedProjectForEntry(state, "u", shared);
  expect(resolveWorkbenchLocation("", workspace, previous).projectId).toBe(
    personal,
  );
  expect(resolveWorkbenchLocation(report, workspace, previous).projectId).toBe(
    shared,
  );
  expect(rememberedProjectForEntry(state, "another actor", null)).toBe(null);
  expect(rememberedProjectForEntry(null, "u", shared)).toBe(shared);
});
