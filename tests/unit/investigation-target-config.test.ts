import { expect, test } from "vitest";
import {
  parseCollectionRequest,
  parseSourceConfig,
} from "../../packages/investigation/src/sources/config.js";

test("repository configuration accepts explicit local and HTTPS targets with optional fixed ref", () => {
  expect(
    parseSourceConfig({ kind: "repository", location: "/tmp/target-repo" }),
  ).toMatchObject({ kind: "repository", location: "/tmp/target-repo" });
  expect(
    parseSourceConfig({
      kind: "repository",
      location: "https://example.com/org/repo.git",
      ref: "main",
      authorizationBinding: "INVESTIGATION_SOURCE_SECRET_GIT",
    }),
  ).toMatchObject({ ref: "main" });
});
test("repository request is structured and refuses a model supplied new location or path escape", () => {
  const config = { kind: "repository", location: "/tmp/target-repo" };
  expect(
    parseCollectionRequest(config, {
      kind: "repository",
      action: "read",
      path: "src/main.ts",
      startLine: 1,
      endLine: 20,
    }),
  ).toMatchObject({ action: "read", path: "src/main.ts" });
  for (const request of [
    { kind: "repository", action: "read", path: "../private.txt" },
    { kind: "repository", action: "list", location: "/tmp/elsewhere" },
    { kind: "repository", action: "search", query: "x", offset: -1 },
  ])
    expect(() => parseCollectionRequest(config, request)).toThrow();
});
test("web target and paths stay within the configured origin and directory", () => {
  const config = { kind: "web", url: "https://example.com/platform" };
  expect(parseSourceConfig(config)).toMatchObject(config);
  expect(
    parseCollectionRequest(config, { kind: "web", path: "/platform/status" }),
  ).toEqual({ kind: "web", path: "/platform/status" });
  for (const path of [
    "https://elsewhere.example/",
    "/admin",
    "/platform/../admin",
    "/platform/%2e%2e/admin",
  ])
    expect(() =>
      parseCollectionRequest(config, { kind: "web", path }),
    ).toThrow();
});
test("URLs and configuration cannot carry embedded credentials or runtime commands", () => {
  for (const config of [
    { kind: "web", url: "https://user:pass@example.com/" },
    { kind: "web", url: "https://example.com/?api_key=secret" },
    { kind: "repository", location: "https://user:pass@example.com/repo.git" },
    { kind: "repository", location: "ext::sh -c anything" },
    { kind: "repository", location: "/tmp/repo", command: "cat /etc/passwd" },
  ])
    expect(() => parseSourceConfig(config)).toThrow();
});

test("explicit Web read from the failed ENTRY run normalizes to the existing GET, without ignoring other fields", () => {
  const config = { kind: "web", url: "https://example.test/observations" };
  for (const path of [undefined, "/observations", "/observations/detail"]) {
    const request = { kind: "web", ...(path ? { path } : {}) };
    expect(
      parseCollectionRequest(config, { ...request, action: "read" }),
    ).toEqual(request);
    expect(parseCollectionRequest(config, request)).toEqual(request);
  }
  for (const extra of [
    { action: "search", query: "r817" },
    { action: "list" },
    { action: "write" },
    { action: null },
    { action: "read", limit: 50 },
    { action: "read", startLine: 1 },
    { action: "read", path: "/" },
    { action: "read", path: "https://example.test/observations" },
  ]) {
    expect(() =>
      parseCollectionRequest(config, { kind: "web", ...extra }),
    ).toThrow();
  }
});
