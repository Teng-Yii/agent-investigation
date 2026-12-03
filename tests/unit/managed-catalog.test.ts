import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import {
  parseManagedCatalog,
  routeSelection,
  managedProviderPatch,
  managedCredentials,
} from "../../packages/investigation/src/provider/catalog";

const fixture = () =>
  JSON.parse(readFileSync("examples/models/installer.json", "utf8"));
test("retains all configured protocols and only public route metadata and declared keys", () => {
  const c = parseManagedCatalog(fixture());
  expect(new Set(c.routes.map((r) => r.protocol)).size).toBe(4);
  expect(routeSelection(c.routes[0]).provider).toBe(
    "investigation-" + c.routes[0].id,
  );
  const env = { OPENAI_API_KEY: "fixture-only", PATH: "unrelated" };
  expect(managedCredentials(c, env)).toEqual({
    OPENAI_API_KEY: "fixture-only",
  });
  expect(managedProviderPatch(c)).not.toContain("fixture-only");
});
test.each([
  "duplicate",
  "missing default",
  "credential literal",
  "querystring",
  "plain-http",
  "invalid budget",
  "unbounded rates",
])("rejects invalid installer configuration (%s)", (kind) => {
  const c = fixture();
  if (kind === "duplicate") c.routes.push(c.routes[0]);
  if (kind === "missing default") c.defaultRoute = "missing";
  if (kind === "credential literal") c.routes[0].apiKey = "fixture-only";
  if (kind === "querystring") c.routes[0].baseUrl += "?key=test";
  if (kind === "plain-http") c.routes[0].baseUrl = "http://example.org";
  if (kind === "invalid budget") c.budgets.CNY.runUnits = "0";
  if (kind === "unbounded rates") c.routes[0].price.cacheReadRate = "-1";
  expect(() => parseManagedCatalog(c)).toThrow();
});
