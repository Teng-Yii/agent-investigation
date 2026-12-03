import { test, expect } from "vitest";
import { localPorts } from "../../scripts/local-options.mjs";
test("defaults remain unchanged and explicit ports permit isolated installs", () => {
  expect(localPorts([], true, false, false)).toEqual({
    dbPort: 55440,
    port: 4321,
  });
  expect(
    localPorts(["--db-port", "16540", "--port", "14321"], true, false, false),
  ).toEqual({ dbPort: 16540, port: 14321 });
  expect(localPorts([], true, true, false).port).toBe(4324);
});
test.each([
  ["--port"],
  ["--port", "0"],
  ["--db-port", "65536"],
  ["--port", "abc"],
  ["--port", "123", "--port", "124"],
])("reject malformed ports %j", (...args) => {
  expect(() => localPorts(args, true, false, false)).toThrow();
});

test("persistent team database override cannot target e2e or standalone mode", async () => {
  const { teamDatabase } = await import("../../scripts/local-options.mjs");
  expect(
    teamDatabase(["--team-database", "investigation_local"], true, true, false),
  ).toBe("investigation_local");
  expect(teamDatabase([], true, true, false)).toBeUndefined();
  for (const [team, real, e2e] of [
    [false, true, false],
    [true, false, false],
    [true, true, true],
  ])
    expect(() =>
      teamDatabase(["--team-database", "investigation_local"], team, real, e2e),
    ).toThrow();
  expect(() =>
    teamDatabase(["--team-database", "investigation_test"], true, true, false),
  ).toThrow();
});
