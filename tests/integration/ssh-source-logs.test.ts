import { afterAll, beforeAll, expect, test } from "vitest";
import { writeFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { localSshFixture } from "../support/ssh-source-fixture";
import { sshLogsAdapter } from "../../packages/investigation/src/sources/ssh-logs";
import type {
  CollectionContext,
  CollectionRequest,
  SshLogsConfig,
} from "../../packages/investigation/src/sources/types";
let fixture: Awaited<ReturnType<typeof localSshFixture>>;
let config: SshLogsConfig;
const context = (
  overrides: Partial<CollectionContext["limits"]> = {},
  signal = new AbortController().signal,
): CollectionContext => ({
  signal,
  resolveSecret: () => {
    throw Error("Logs need no secret");
  },
  limits: {
    timeoutMs: 5000,
    maxBytes: 8192,
    maxRows: 100,
    maxFiles: 8,
    maxScanBytes: 100000,
    ...overrides,
  },
});
const request: CollectionRequest = {
  kind: "logs",
  query: "failed [literal]",
  timeStart: "2026-11-16T00:00:00Z",
  timeEnd: "2026-11-16T00:05:00Z",
  includeArchives: false,
};
beforeAll(async () => {
  fixture = await localSshFixture();
  config = {
    kind: "ssh-logs",
    ssh: fixture.ssh,
    currentPath: join(fixture.dir, "current.log"),
    archivePatterns: [join(fixture.dir, "history-*.gz")],
    timezone: "Asia/Shanghai",
  };
  await writeFile(
    config.currentPath,
    "2026-11-17T00:00:00Z today's unrelated event\n",
  );
  await writeFile(
    join(fixture.dir, "history-misleading-name.gz"),
    gzipSync(
      "2026-11-16 08:00:00 start\n2026-11-16 08:02:00 failed [literal]\n2026-11-16 08:05:00 end\nunparsed stack line\n",
    ),
  );
});
afterAll(async () => {
  await fixture?.close();
});
test("current miss searches gzip archives using content timestamps and configured timezone", async () => {
  const result = await sshLogsAdapter.collect(config, request, context());
  expect(result.text).toContain("failed [literal]");
  expect(result.text).not.toContain("today's");
  expect(result.metadata).toMatchObject({
    archivesSearched: true,
    matchedRows: 1,
    unparsedLines: 1,
    partialCoverage: true,
  });
  expect(result.metadata.files).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        timeStart: "2026-11-16T00:00:00Z",
        timeEnd: "2026-11-16T00:05:00Z",
      }),
    ]),
  );
  expect(result.truncated).toBe(false);
});
test("literal query never becomes a shell command or a regex", async () => {
  const result = await sshLogsAdapter.collect(
    config,
    { ...request, query: "$(touch impossible)" },
    context(),
  );
  expect(result.metadata.matchedRows).toBe(0);
  expect(result.text).not.toContain("failed [literal]");
});
test("bounded scan reports truncation instead of claiming a complete absence", async () => {
  const result = await sshLogsAdapter.collect(
    config,
    request,
    context({ maxScanBytes: 15 }),
  );
  expect(result.truncated).toBe(true);
  expect(result.metadata.partialCoverage).toBe(true);
});
test("output and file limits are enforced with explicit partial coverage", async () => {
  const result = await sshLogsAdapter.collect(
    config,
    { ...request, includeArchives: true },
    context({ maxFiles: 1 }),
  );
  expect(result.truncated).toBe(true);
  expect(result.metadata.partialCoverage).toBe(true);
  expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(8192);
});
test("symlink files cannot expose content outside configured paths", async () => {
  await writeFile(
    join(fixture.dir, "outside.log"),
    "2026-11-16T00:01:00Z forbidden secret marker\n",
  );
  await symlink(
    join(fixture.dir, "outside.log"),
    join(fixture.dir, "linked.log"),
  );
  const result = await sshLogsAdapter.collect(
    {
      ...config,
      currentPath: join(fixture.dir, "linked.log"),
      archivePatterns: [],
    },
    { ...request, query: "marker" },
    context(),
  );
  expect(result.text).not.toContain("forbidden secret");
  expect(result.metadata.partialCoverage).toBe(true);
});
test("rejects traversal, invalid dates and pre-cancelled operations before SSH", async () => {
  await expect(
    sshLogsAdapter.collect(
      { ...config, currentPath: "/var/log/../secrets" },
      request,
      context(),
    ),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  await expect(
    sshLogsAdapter.collect(
      config,
      { ...request, timeStart: "yesterday" },
      context(),
    ),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  const abort = new AbortController();
  abort.abort();
  await expect(
    sshLogsAdapter.collect(config, request, context({}, abort.signal)),
  ).rejects.toMatchObject({ code: "CANCELLED" });
});
test("connection check confirms readable log capability over actual SSH", async () => {
  await expect(sshLogsAdapter.check(config, context())).resolves.toMatchObject({
    ready: true,
    capabilities: ["logs"],
  });
});
test("explicit archive inclusion searches archives even when current has a match", async () => {
  const path = join(fixture.dir, "matching-current.log");
  await writeFile(path, "2026-11-16T00:01:00Z failed [literal] current\n");
  const omitted = await sshLogsAdapter.collect(
    { ...config, currentPath: path },
    request,
    context(),
  );
  expect(omitted.metadata).toMatchObject({
    archivesSearched: false,
    matchedRows: 1,
  });
  const included = await sshLogsAdapter.collect(
    { ...config, currentPath: path },
    { ...request, includeArchives: true },
    context(),
  );
  expect(included.metadata).toMatchObject({
    archivesSearched: true,
    matchedRows: 2,
  });
});
test("SSH host identity is required and backend diagnostics are not returned", async () => {
  const cfg = join(fixture.dir, "untrusted-config");
  const { readFile } = await import("node:fs/promises");
  await writeFile(
    cfg,
    (await readFile(fixture.ssh.configFile, "utf8")).replace(
      /UserKnownHostsFile .+/,
      `UserKnownHostsFile ${join(fixture.dir, "absent-hosts")}`,
    ),
  );
  await expect(
    sshLogsAdapter.check(
      { ...config, ssh: { ...fixture.ssh, configFile: cfg } },
      context(),
    ),
  ).rejects.toMatchObject({
    code: "UNAVAILABLE",
    message: "SSH source is unavailable",
  });
});
test("parent directory symlinks and special files cannot be scanned", async () => {
  const path = join(fixture.dir, "linked-directory");
  await symlink(fixture.dir, path);
  const result = await sshLogsAdapter.collect(
    { ...config, currentPath: join(path, "current.log"), archivePatterns: [] },
    request,
    context(),
  );
  expect(result.metadata.partialCoverage).toBe(true);
  expect(result.metadata.scanBytes).toBe(0);
});
test("corrupt gzip archives preserve available evidence and report incomplete coverage", async () => {
  const path = join(fixture.dir, "corrupt.gz");
  await writeFile(path, Buffer.from("1f8b0800000000000003ff", "hex"));
  const result = await sshLogsAdapter.collect(
    { ...config, archivePatterns: [path] },
    request,
    context(),
  );
  expect(result.metadata).toMatchObject({
    partialCoverage: true,
    archivesSearched: true,
  });
  expect(result.metadata.files).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ path, unreadable: true }),
    ]),
  );
});
test("a gap between observed file ranges is partial coverage", async () => {
  const first = join(fixture.dir, "range-first.log");
  const last = join(fixture.dir, "range-last.log");
  await writeFile(first, "2026-11-16T00:00:00Z before gap\n");
  await writeFile(last, "2026-11-16T00:05:00Z after gap\n");
  const result = await sshLogsAdapter.collect(
    { ...config, currentPath: first, archivePatterns: [last] },
    { ...request, query: "gap", includeArchives: true },
    context(),
  );
  expect(result.metadata).toMatchObject({
    matchedRows: 2,
    partialCoverage: true,
  });
});
test("time coverage preserves subsecond timestamps", async () => {
  const path = join(fixture.dir, "fractional.log");
  await writeFile(path, "2026-11-16T00:00:00.500Z event\n");
  const result = await sshLogsAdapter.collect(
    { ...config, currentPath: path, archivePatterns: [] },
    {
      ...request,
      query: "event",
      timeStart: "2026-11-16T00:00:00.500Z",
      timeEnd: "2026-11-16T00:00:00.500Z",
    },
    context(),
  );
  expect(result.metadata.files).toEqual([
    expect.objectContaining({
      timeStart: "2026-11-16T00:00:00.500000Z",
      timeEnd: "2026-11-16T00:00:00.500000Z",
    }),
  ]);
  expect(result.metadata.partialCoverage).toBe(false);
});
