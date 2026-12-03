import { execFileSync, spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { repositoryAdapter } from "../../packages/investigation/src/sources/repository";
import type {
  CollectionContext,
  CollectionRequest,
  RepositoryConfig,
} from "../../packages/investigation/src/sources/types";

const context = (
  limits: Partial<CollectionContext["limits"]> = {},
  signal = new AbortController().signal,
): CollectionContext => ({
  signal,
  limits: {
    timeoutMs: 10000,
    maxFiles: 32,
    maxBytes: 4000,
    maxScanBytes: 100000,
    maxRows: 20,
    ...limits,
  },
  resolveSecret: () => {
    throw new Error("unexpected secret resolution");
  },
});
let root: string, repo: string, commit: string;
const git = (...args: string[]) =>
  execFileSync("/usr/bin/git", args, {
    cwd: repo,
    env: {
      PATH: "/usr/bin:/bin",
      HOME: root,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  })
    .toString()
    .trim();
const read = (
  request: Omit<Extract<CollectionRequest, { kind: "repository" }>, "kind">,
  options: Partial<RepositoryConfig> = {},
  ctx = context(),
) =>
  repositoryAdapter.collect(
    { kind: "repository", location: repo, ...options },
    { kind: "repository", ...request },
    ctx,
  );
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "repo-source-fixture-"));
  repo = join(root, "work");
  await mkdir(repo);
  git("init", "-q", "--template=", "-b", "main");
  await mkdir(join(repo, "src"));
  await writeFile(join(repo, "src/main.ts"), "first\nfixed [value]\nthird\n");
  await writeFile(join(repo, "README.md"), "project notes\n");
  await writeFile(join(repo, ".gitignore"), "ignored.txt\n");
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-qm",
    "initial",
  );
  commit = git("rev-parse", "HEAD");
  await writeFile(join(repo, "src/main.ts"), "first\nworking [value]\nthird\n");
  await writeFile(join(repo, "src/new.ts"), "untracked\n");
  await writeFile(join(repo, ".env.local"), "fixture secret");
  await writeFile(join(repo, "ignored.txt"), "fixture ignored");
  await writeFile(join(repo, "blob.ts"), Buffer.from([65, 0, 66]));
  await symlink(join(repo, "README.md"), join(repo, "link.ts"));
  await symlink(join(repo, "src"), join(repo, "src-link"));
  await mkdir(join(repo, "node_modules"));
  await writeFile(join(repo, "node_modules/vendor.ts"), "dependency\n");
});
afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});
test("local discovery inventories only eligible worktree text and returns a resumable page", async () => {
  const discovered: string[] = [];
  let offset: number | undefined = 0;
  for (let i = 0; i < 12 && offset !== undefined; i++) {
    const result = await read(
      { action: "list", offset },
      {},
      context({ maxFiles: 2 }),
    );
    expect(result).toMatchObject({
      materialKind: "document",
      metadata: { view: "worktree", commit, dirtyAtDiscovery: true },
    });
    discovered.push(...(result.metadata.files as string[]));
    offset = result.metadata.nextOffset as number | undefined;
    if (offset !== undefined) expect(result.truncated).toBe(true);
  }
  expect(discovered.sort()).toEqual([
    ".gitignore",
    "README.md",
    "src/main.ts",
    "src/new.ts",
  ]);
});
test("code excerpts, documentation and literal matches cite their actual source", async () => {
  const req = {
    action: "read" as const,
    path: "src/main.ts",
    startLine: 2,
    endLine: 2,
  };
  expect(await read(req)).toMatchObject({
    materialKind: "code",
    text: expect.stringContaining("working [value]"),
    metadata: { path: "src/main.ts", startLine: 2, endLine: 2 },
  });
  expect(await read(req, { ref: commit })).toMatchObject({
    materialKind: "code",
    text: expect.stringContaining("fixed [value]"),
    metadata: { view: "commit", commit, dirtyAtDiscovery: null },
  });
  expect(await read({ action: "read", path: "README.md" })).toMatchObject({
    materialKind: "document",
  });
  const matches = await read({
    action: "search",
    query: "[value]",
    path: "src",
  });
  expect(matches.text).toContain("src/main.ts:2: working [value]");
  expect(matches.text).not.toContain("untracked");
  expect(matches.materialKind).toBe("document");
});
test("direct reads enforce configured root, exclusions and index membership", async () => {
  for (const path of [
    "../README.md",
    ".git/config",
    ".env.local",
    "link.ts",
    "src-link/main.ts",
    "ignored.txt",
    "node_modules/vendor.ts",
    "blob.ts",
  ])
    await expect(read({ action: "read", path })).rejects.toMatchObject({
      code: expect.stringMatching(/INVALID_INPUT|FORBIDDEN|UNAVAILABLE/),
    });
  await expect(
    read({ action: "list" }, { location: join(repo, "src") }),
  ).rejects.toMatchObject({ code: "UNAVAILABLE" });
});
test("list, output and scan limits never imply complete absence", async () => {
  expect(
    await read({ action: "list", path: "src" }, {}, context({ maxFiles: 1 })),
  ).toMatchObject({ truncated: true, metadata: { nextOffset: 1 } });
  const small = await read(
    { action: "read", path: "src/main.ts" },
    {},
    context({ maxRows: 1 }),
  );
  expect(small.truncated).toBe(true);
  expect(small.text).not.toContain("working");
  const none = await read(
    { action: "search", path: "src", query: "not present" },
    {},
    context({ maxScanBytes: 4 }),
  );
  expect(none.truncated).toBe(true);
});
test("untracked names and nontext contents cannot enter discovery as readable files", async () => {
  const names = [
    "100644 000000 0\tignored.txt",
    ".envrc",
    "auth.json",
    "control.ts",
    "key-paste.txt",
  ];
  for (const name of names)
    await writeFile(
      join(repo, name),
      name === "control.ts"
        ? Buffer.from([1, 2, 3])
        : name === "key-paste.txt"
          ? "-----BEGIN PRIVATE KEY-----"
          : "test fixture",
    );
  try {
    const result = await read({ action: "list" });
    expect(result.metadata.files).toEqual([
      ".gitignore",
      "README.md",
      "src/main.ts",
      "src/new.ts",
    ]);
    expect(result.metadata.codeFiles).toEqual(["src/main.ts", "src/new.ts"]);
  } finally {
    for (const name of names) await rm(join(repo, name));
  }
});
test("worktree evidence does not write the index, and a linked checkout retains its own uncommitted state", async () => {
  const linked = join(root, "linked-worktree");
  git("worktree", "add", "-q", "--detach", linked, commit);
  const indexPath = execFileSync("/usr/bin/git", [
    "-C",
    linked,
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "index",
  ])
    .toString()
    .trim();
  const index = await readFile(indexPath);
  expect(
    await repositoryAdapter.check(
      { kind: "repository", location: linked },
      context(),
    ),
  ).toMatchObject({
    ready: true,
    details: { view: "worktree", dirtyAtDiscovery: false, commit },
  });
  await writeFile(join(linked, "notes.md"), "linked checkout");
  expect(
    await read({ action: "read", path: "notes.md" }, { location: linked }),
  ).toMatchObject({
    text: expect.stringContaining("linked checkout"),
    metadata: { dirtyAtDiscovery: true, commit },
  });
  expect(await readFile(indexPath)).toEqual(index);
});
test("worktree cleanliness describes discovery even when a file changes before it is read", async () => {
  const selected = join(root, "changed-after-discovery");
  git("clone", "-q", repo, selected);
  const ctx = context();
  let changed = false;
  Object.defineProperty(ctx.limits, "maxFiles", {
    get() {
      if (!changed) {
        writeFileSync(join(selected, "src/main.ts"), "changed after discovery");
        changed = true;
      }
      return 32;
    },
  });
  const result = await read(
    { action: "read", path: "src/main.ts" },
    { location: selected },
    ctx,
  );
  expect(result).toMatchObject({
    metadata: { view: "worktree", commit, dirtyAtDiscovery: false },
    text: expect.stringContaining("changed after discovery"),
  });
  expect(result.metadata).not.toHaveProperty("dirty");
});
test("range reads and literal searches redact complete JSON parents before slicing and preserve source lines", async () => {
  const path = "structured.json";
  await writeFile(
    join(repo, path),
    [
      "{",
      '  "credentials": {',
      '    "contents": "fixture-object-value"',
      "  },",
      '  "accessToken": [',
      '    "fixture-array-value"',
      "  ],",
      '  "public": "safe line below"',
      "}",
    ].join("\n"),
  );
  try {
    const range = await read({
      action: "read",
      path,
      startLine: 3,
      endLine: 3,
    });
    expect(range.text).not.toMatch(/fixture-object-value|contents/);
    expect(range).toMatchObject({
      metadata: { startLine: 3, endLine: 3 },
      text: expect.stringContaining("structured.json:3:"),
    });
    const secret = await read({
      action: "search",
      path,
      query: "fixture-array-value",
    });
    expect(secret.text).toBe("");
    expect(secret.metadata.files).toEqual([]);
    const visible = await read({
      action: "search",
      path,
      query: "safe line below",
    });
    expect(visible.text).toBe(
      'structured.json:8:   "public": "safe line below"',
    );
  } finally {
    await rm(join(repo, path));
  }
});
test("contact fields stay masked in source excerpts, searches and embedded JSON strings", async () => {
  const path = "people.json";
  const embedded = JSON.stringify({
    more: JSON.stringify({
      idcard: "contact-fixture-nested",
      note: "keep nested context",
    }),
  });
  await writeFile(
    join(repo, path),
    [
      "{",
      '  "email":',
      '    "contact-fixture-email",',
      '  "MOBILE": [',
      '    "contact-fixture-array"',
      "  ],",
      '  "embedded": ' + JSON.stringify(embedded) + ",",
      '  "visible": "keep source line"',
      "}",
    ].join("\n"),
  );
  try {
    for (const line of [3, 5, 7]) {
      const result = await read({
        action: "read",
        path,
        startLine: line,
        endLine: line,
      });
      expect(result.text).not.toContain("contact-fixture");
      expect(result.metadata).toMatchObject({ startLine: line, endLine: line });
      if (line === 7) {
        expect(result.text).toContain("[REDACTED]");
        expect(result.text).toContain("keep nested context");
      }
    }
    expect(
      (await read({ action: "search", path, query: "contact-fixture" })).text,
    ).toBe("");
    expect(
      (await read({ action: "search", path, query: "keep source line" })).text,
    ).toContain("people.json:8:");
  } finally {
    await rm(join(repo, path));
  }
});
test("oversized files are not partially redacted and plain text keeps trustworthy line numbers", async () => {
  const large = "large-settings.json",
    multiline = "multiline.txt";
  await writeFile(
    join(repo, large),
    '{"public":"' + "a".repeat(1_000_000) + '"}',
  );
  await writeFile(
    join(repo, multiline),
    'secret="fixture first\nfixture second"\nvisible third line',
  );
  try {
    const ctx = context({ maxScanBytes: 2_000_000 });
    await expect(
      read({ action: "read", path: large, startLine: 1, endLine: 1 }, {}, ctx),
    ).rejects.toMatchObject({ code: "LIMIT" });
    expect(await read({ action: "list", path: large }, {}, ctx)).toMatchObject({
      truncated: true,
      metadata: { files: [] },
    });
    await expect(
      read({ action: "read", path: multiline, startLine: 2, endLine: 2 }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
  } finally {
    await rm(join(repo, large));
    await rm(join(repo, multiline));
  }
});
test("a replaced working directory cannot publish new contents under the original commit", async () => {
  const selected = join(root, "selected-repo"),
    replacement = join(root, "replacement-repo");
  git("clone", "-q", repo, selected);
  git("clone", "-q", repo, replacement);
  await writeFile(
    join(replacement, "src/main.ts"),
    "text from a different checkout",
  );
  const ctx = context();
  let swapped = false;
  // Place the replacement between inventory discovery and reading its first candidate.
  Object.defineProperty(ctx.limits, "maxFiles", {
    get() {
      if (!swapped) {
        renameSync(selected, join(root, "previous-repo"));
        renameSync(replacement, selected);
        swapped = true;
      }
      return 32;
    },
  });
  // Restore the old path at output formatting if any replacement bytes were read;
  // a last-minute pathname recheck alone must not make this test pass.
  let replacementRead = false;
  Object.defineProperty(ctx.limits, "maxRows", {
    get() {
      if (swapped && !replacementRead) {
        renameSync(selected, replacement);
        renameSync(join(root, "previous-repo"), selected);
        replacementRead = true;
      }
      return 20;
    },
  });
  await expect(
    read({ action: "read", path: "src/main.ts" }, { location: selected }, ctx),
  ).rejects.toMatchObject({ code: "UNAVAILABLE" });
  expect(swapped).toBe(true);
  expect(replacementRead).toBe(false);
});
test("search pages keep the first match of the following file", async () => {
  await writeFile(join(repo, "src/next.ts"), "working [value] again");
  try {
    const query = { action: "search" as const, path: "src", query: "[value]" };
    const first = await read(query, {}, context({ maxRows: 1 }));
    expect(first.text).toContain("src/main.ts:2:");
    expect(first.metadata.nextOffset).toEqual(expect.any(Number));
    const next = await read(
      { ...query, offset: first.metadata.nextOffset as number },
      {},
      context({ maxRows: 1 }),
    );
    expect(next.text).toContain("src/next.ts:1:");
  } finally {
    await rm(join(repo, "src/next.ts"));
  }
});
test("listing cannot loop on an offset when one name exceeds output capacity", async () => {
  await expect(
    read({ action: "list", path: "src" }, {}, context({ maxBytes: 1 })),
  ).rejects.toMatchObject({ code: "LIMIT" });
});
test("sandbox ignores repository-defined clean filters and fsmonitor commands", async () => {
  const marker = join(root, "unexpected-hook");
  git("config", "core.fsmonitor", join(root, "hook"));
  git("config", "filter.marker.clean", join(root, "hook"));
  await writeFile(
    join(root, "hook"),
    '#!/bin/sh\ntouch "' + marker + '"\ncat\n',
    { mode: 0o700 },
  );
  await writeFile(join(repo, ".gitattributes"), "*.ts filter=marker\n");
  try {
    expect(
      (await read({ action: "read", path: "src/main.ts" })).text,
    ).toContain("working");
    await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    git("config", "--unset", "core.fsmonitor");
    git("config", "--unset", "filter.marker.clean");
    await rm(join(repo, ".gitattributes"));
  }
});
test("invalid remotes and ref expressions fail before accessing transport", async () => {
  for (const location of [
    "ssh://git@example.invalid/repo",
    "https://user:bad@example.invalid/repo",
    "https://example.invalid/repo?token=secret",
    "https://example.invalid/repo#x",
    "http://example.invalid/repo",
    "ext::command",
    "relative",
  ])
    await expect(read({ action: "list" }, { location })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
  for (const ref of [
    "--help",
    "HEAD:README.md",
    "main~1",
    "main..dev",
    "main^{tree}",
  ])
    await expect(read({ action: "list" }, { ref })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
});
test("smart HTTP fetch uses the explicitly bound authorization and enforces a transfer file limit", async () => {
  const bare = join(root, "remote.git");
  git("clone", "--bare", "--quiet", repo, bare);
  const serving = createServer((req, res) => {
    if (req.headers.authorization !== "Bearer fixture-value") {
      res.writeHead(401).end();
      return;
    }
    const url = new URL(req.url!, "http://localhost");
    const proc = spawn("/usr/bin/git", ["http-backend"], {
      env: {
        PATH: "/usr/bin:/bin",
        HOME: root,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method,
        CONTENT_TYPE: req.headers["content-type"],
        HTTP_GIT_PROTOCOL: req.headers["git-protocol"] as string | undefined,
        REMOTE_ADDR: "127.0.0.1",
      },
      stdio: ["pipe", "pipe", "ignore"],
    });
    req.pipe(proc.stdin);
    proc.stdin.on("error", () => {});
    let headers: Buffer | undefined = Buffer.alloc(0);
    proc.stdout.on("data", (chunk: Buffer) => {
      if (!headers) {
        res.write(chunk);
        return;
      }
      headers = Buffer.concat([headers, chunk]);
      const split = headers.indexOf("\r\n\r\n");
      if (split < 0) return;
      for (const line of headers.subarray(0, split).toString().split("\r\n")) {
        const i = line.indexOf(":");
        if (i < 0) continue;
        if (line.slice(0, i).toLowerCase() === "status")
          res.statusCode = Number.parseInt(line.slice(i + 1));
        else res.setHeader(line.slice(0, i), line.slice(i + 1).trim());
      }
      res.write(headers.subarray(split + 4));
      headers = undefined;
    });
    proc.on("close", () => res.end());
  });
  await new Promise<void>((resolve) => serving.listen(0, "127.0.0.1", resolve));
  const location =
    "http://127.0.0.1:" +
    (serving.address() as { port: number }).port +
    "/remote.git";
  const options = {
    location,
    ref: "main",
    authorizationBinding: "INVESTIGATION_SOURCE_SECRET_FIXTURE",
  };
  const ctx = { ...context(), resolveSecret: () => "Bearer fixture-value" };
  try {
    await expect(
      read({ action: "read", path: "src/main.ts" }, { location }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    const result = await read(
      { action: "read", path: "src/main.ts" },
      options,
      ctx,
    );
    expect(result).toMatchObject({
      text: expect.stringContaining("fixed [value]"),
      metadata: { view: "commit", commit },
    });
    expect(JSON.stringify(result)).not.toContain("fixture-value");
    await writeFile(join(repo, "big.bin"), randomBytes(160000));
    git("add", "big.bin");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "big",
    );
    git("push", "--quiet", bare, "main");
    await expect(read({ action: "list" }, options, ctx)).rejects.toMatchObject({
      code: expect.stringMatching(/UNAVAILABLE|LIMIT/),
    });
  } finally {
    serving.closeAllConnections();
    await new Promise<void>((resolve) => serving.close(() => resolve()));
  }
});
test("cancelling an active remote request terminates transport before timeout", async () => {
  const abort = new AbortController();
  const server = createServer(() => abort.abort());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const location =
      "http://127.0.0.1:" +
      (server.address() as { port: number }).port +
      "/slow.git";
    await expect(
      read({ action: "list" }, { location }, context({}, abort.signal)),
    ).rejects.toMatchObject({ code: "CANCELLED" });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("time limits and redirects release the scratch repository and do not forward headers", async () => {
  const scratch = join(root, "transient-home");
  await mkdir(scratch);
  let redirected = false,
    slowReached = false;
  const server = createServer((req, res) => {
    if (req.url?.startsWith("/redirect/"))
      res.writeHead(302, { Location: "/different-destination" }).end();
    else if (req.url?.startsWith("/slow/")) slowReached = true;
    else {
      redirected = true;
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  vi.stubEnv("TMPDIR", scratch);
  try {
    const origin =
      "http://127.0.0.1:" + (server.address() as { port: number }).port;
    const bound = {
      location: origin + "/redirect",
      authorizationBinding: "INVESTIGATION_SOURCE_SECRET_FIXTURE",
    };
    await expect(
      read({ action: "list" }, bound, {
        ...context(),
        resolveSecret: () => "Bearer fixture-value",
      }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(redirected).toBe(false);
    await expect(
      read(
        { action: "list" },
        { location: origin + "/slow" },
        context({ timeoutMs: 900 }),
      ),
    ).rejects.toMatchObject({ code: "LIMIT" });
    expect(slowReached).toBe(true);
    expect(await readdir(scratch)).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
test("repository-scoped ignore overrides cannot expose ignored files", async () => {
  const override = join(repo, ".localignore");
  await writeFile(override, "src/new.ts\n");
  git("config", "core.excludesFile", override);
  try {
    await expect(
      read({ action: "read", path: "src/new.ts" }),
    ).rejects.toMatchObject({
      code: expect.stringMatching(/FORBIDDEN|UNAVAILABLE/),
    });
    expect(
      (await read({ action: "list", path: "src" })).metadata.files,
    ).toEqual(["src/main.ts"]);
  } finally {
    git("config", "--unset", "core.excludesFile");
    await rm(override);
  }
});

test("an immutable local revision uses the repository's object format", async () => {
  const sha = join(root, "sha256-repo");
  await mkdir(sha);
  git("-C", sha, "init", "--template=", "--object-format=sha256", "-q");
  await writeFile(join(sha, "source.ts"), "export const format='sha256';\n");
  git("-C", sha, "add", "source.ts");
  git(
    "-C",
    sha,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-qm",
    "sha256 source",
  );
  const ref = git("-C", sha, "rev-parse", "HEAD");
  expect(ref).toHaveLength(64);
  expect(
    await read({ action: "read", path: "source.ts" }, { location: sha, ref }),
  ).toMatchObject({
    materialKind: "code",
    text: expect.stringContaining("sha256"),
    metadata: { commit: ref, view: "commit" },
  });
});
