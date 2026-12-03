import { startFakeHttp } from "../support/fake-http";
import { test, expect } from "vitest";
import { DeepSeekHarness } from "@deepseek-ai/dsh-sdk-client";
import {
  mkdtemp,
  writeFile,
  readFile,
  rm,
  mkdir,
  symlink,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

test("deny_unregistered_tools: parent and child expose no host shell or file tools", async () => {
  const dir = await mkdtemp(join(tmpdir(), "investigation-g0-"));
  const trace = join(dir, "calls.jsonl");
  const patch = join(dir, "fake.patch.yml");
  await writeFile(
    patch,
    "- insert:\n    - id: investigation-fake-provider\n      name: " +
      JSON.stringify(resolve("tests/support/fake-provider.mjs")) +
      "\n    - id: child-probe\n      name: " +
      JSON.stringify(resolve("tests/support/child-plugin.mjs")) +
      "\n",
  );
  const harness = new DeepSeekHarness({
    profile: "sdk-minimal",
    dshHome: join(dir, "home"),
    processCwd: dir,
    patches: [resolve("profiles/investigation.patch.yml"), patch],
    provider: "investigation-fake",
    model: "fixture",
    maxTokens: 100,
    env: { PATH: process.env.PATH, HOME: dir, INVESTIGATION_TEST_TRACE: trace },
    initializeTimeoutMs: 20000,
    requestTimeoutMs: 20000,
  });
  try {
    const result = await harness.run("Return the fixture response.");
    expect(result.finalResponse).toBe("fixture-complete");
    const calls = (await readFile(trace, "utf8"))
      .trim()
      .split("\n")
      .map(JSON.parse);
    expect(calls).toHaveLength(2);
    expect(calls.some((c) => c.sessionId.startsWith("g0-child-"))).toBe(true);
    expect(calls.map((c) => c.tools)).toEqual([[], []]);
  } finally {
    await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test.each([false, "disconnect", "conflict"] as const)(
  "billion-context provider attempts remain visible: %s",
  async (failure) => {
    const dir = await mkdtemp(join(tmpdir(), "investigation-bili-"));
    const fake = await startFakeHttp(failure === "conflict" ? false : failure);
    const plugins = join(dir, "home/profiles/sdk-minimal/node_modules");
    await mkdir(plugins, { recursive: true });
    await symlink(
      resolve("node_modules/billion-context"),
      join(plugins, "billion-context"),
    );
    const patch = join(dir, "http.patch.yml");
    await writeFile(
      patch,
      `- id: llm-deepseek
  disabled: false
  config:
    apiKeyEnv: INVESTIGATION_FAKE_KEY
    baseURL: ${JSON.stringify(fake.url)}
    retryPolicy:
      mode: normal
      maxRetries: 0
${failure === "conflict" ? "- id: compaction-basic\n  config:\n    auto: true\n" : ""}- insert:
    - id: investigation-readiness
      name: ${JSON.stringify(resolve("packages/investigation/src/plugin.ts"))}
      config:
        contextMode: billion
    - id: attempt-probe
      name: ${JSON.stringify(resolve("tests/support/observe-plugin.mjs"))}
    - id: typert
      name: '@deepseek-ai/dsh-typert-registry'
    - id: commands
      name: '@deepseek-ai/dsh-commands'
`,
    );
    const harness = new DeepSeekHarness({
      profile: "sdk-minimal",
      dshHome: join(dir, "home"),
      processCwd: dir,
      patches: [
        resolve("profiles/investigation.patch.yml"),
        resolve("node_modules/billion-context/dsh.bundle.patch.yml"),
        patch,
      ],
      provider: "deepseek-official",
      model: "deepseek-v4-flash",
      maxTokens: 100,
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        XDG_STATE_HOME: join(dir, "state"),
        XDG_CONFIG_HOME: join(dir, "config"),
        BILI_SESSIONS_DIR: join(dir, "bili-sessions"),
        BILI_REPLAY_RETRY_MAX: "1",
        ACP_AUTO_UPDATE: "0",
        BILI_ADVISORY_CHECK: "0",
        BILI_SQLITE_AUTO_DOWNLOAD: "0",
        BILI_ZONE_PORT: String(Number(new URL(fake.url).port) + 1),
        INVESTIGATION_READY: join(dir, "ready"),
        INVESTIGATION_TEST_TRACE: join(dir, "attempts.jsonl"),
        INVESTIGATION_FAKE_KEY: "fixture-only-not-a-real-key",
      },
      initializeTimeoutMs: 10000,
      requestTimeoutMs: 10000,
    });
    try {
      if (failure === "conflict") {
        await expect(
          harness.run("Return the fixture response."),
        ).rejects.toThrow("Native auto-compaction");
        expect(fake.requests).toHaveLength(0);
        return;
      }
      const result = await harness.run("Return the fixture response.");
      if (failure === "disconnect") {
        expect(result.finishReason).toBe("error");
        expect(fake.requests).toHaveLength(1);
      } else {
        expect(result.finalResponse).toBe("fixture-complete");
        expect(fake.requests).toHaveLength(1);
      }
      const observed = (await readFile(join(dir, "attempts.jsonl"), "utf8"))
        .trim()
        .split("\n");
      expect(observed).toHaveLength(fake.requests.length);
      expect(
        (fake.requests[0].body.tools ?? []).map((t: any) => t.name),
      ).toContain("compress");
    } catch (error) {
      console.error(
        "isolated fixture stderr",
        (harness.client as any).stderrTail,
      );
      throw error;
    } finally {
      await harness.close();
      await fake.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test("all_attempts_are_observed including provider retry", async () => {
  const dir = await mkdtemp(join(tmpdir(), "investigation-meter-"));
  const fake = await startFakeHttp(true);
  const trace = join(dir, "observed.jsonl");
  const patch = join(dir, "probe.patch.yml");
  await writeFile(
    patch,
    `- id: llm-deepseek
  disabled: false
  config:
    apiKeyEnv: INVESTIGATION_FAKE_KEY
    baseURL: ${JSON.stringify(fake.url)}
- insert:
    - id: investigation-probe
      name: ${JSON.stringify(resolve("tests/support/observe-plugin.mjs"))}
`,
  );
  const harness = new DeepSeekHarness({
    profile: "sdk-minimal",
    dshHome: join(dir, "home"),
    processCwd: dir,
    patches: [resolve("profiles/investigation.patch.yml"), patch],
    provider: "deepseek-official",
    model: "deepseek-v4-flash",
    maxTokens: 100,
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      INVESTIGATION_FAKE_KEY: "fixture-only-not-a-real-key",
      INVESTIGATION_TEST_TRACE: trace,
    },
    initializeTimeoutMs: 10000,
    requestTimeoutMs: 20000,
  });
  try {
    expect(
      (await harness.run("Return the fixture response.")).finalResponse,
    ).toBe("fixture-complete");
    const observed = (await readFile(trace, "utf8"))
      .trim()
      .split("\n")
      .map(JSON.parse);
    expect(fake.requests).toHaveLength(2);
    expect(observed).toHaveLength(2);
  } finally {
    await harness.close();
    await fake.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("resume_replays_committed_history without resending a completed request", async () => {
  const dir = await mkdtemp(join(tmpdir(), "investigation-resume-"));
  const trace = join(dir, "calls.jsonl");
  const patch = join(dir, "fake.patch.yml");
  await writeFile(
    patch,
    "- insert:\n    - id: fake\n      name: " +
      JSON.stringify(resolve("tests/support/fake-provider.mjs")) +
      "\n",
  );
  const options = {
    profile: "sdk-minimal",
    dshHome: join(dir, "home"),
    processCwd: dir,
    patches: [resolve("profiles/investigation.patch.yml"), patch],
    provider: "investigation-fake",
    model: "fixture",
    maxTokens: 100,
    env: { PATH: process.env.PATH, HOME: dir, INVESTIGATION_TEST_TRACE: trace },
    initializeTimeoutMs: 10000,
    requestTimeoutMs: 10000,
  };
  const first = new DeepSeekHarness(options);
  let second: DeepSeekHarness | undefined;
  try {
    const result = await first.run("unique-original-evidence");
    await first.close();
    second = new DeepSeekHarness(options);
    const resumed = await second.resumeSession(result.sessionId);
    expect((await readFile(trace, "utf8")).trim().split("\n")).toHaveLength(1);
    await resumed.run("Continue from saved evidence");
    const calls = (await readFile(trace, "utf8"))
      .trim()
      .split("\n")
      .map(JSON.parse);
    expect(calls).toHaveLength(2);
    expect(JSON.stringify(calls[1].messages)).toContain(
      "unique-original-evidence",
    );
  } finally {
    await first.close();
    await second?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("selection_changes_on_next_boundary without mutating in-flight request", async () => {
  const dir = await mkdtemp(join(tmpdir(), "investigation-selection-"));
  const trace = join(dir, "calls.jsonl");
  const patch = join(dir, "fake.patch.yml");
  await writeFile(
    patch,
    "- insert:\n    - id: fake\n      name: " +
      JSON.stringify(resolve("tests/support/fake-provider.mjs")) +
      "\n    - id: selection\n      name: " +
      JSON.stringify(resolve("tests/support/selection-plugin.mjs")) +
      "\n",
  );
  const harness = new DeepSeekHarness({
    profile: "sdk-minimal",
    dshHome: join(dir, "home"),
    processCwd: dir,
    patches: [resolve("profiles/investigation.patch.yml"), patch],
    provider: "investigation-fake",
    model: "fixture",
    maxTokens: 100,
    env: { PATH: process.env.PATH, HOME: dir, INVESTIGATION_TEST_TRACE: trace },
    initializeTimeoutMs: 10000,
    requestTimeoutMs: 10000,
  });
  try {
    const session = harness.session();
    await session.run("first");
    await session.run("second");
    const calls = (await readFile(trace, "utf8"))
      .trim()
      .split("\n")
      .map(JSON.parse);
    expect(calls.map((c) => c.model)).toEqual(["fixture", "fixture-strong"]);
  } finally {
    await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("runtime cancellation aborts an active request rather than just SDK waiting", async () => {
  const dir = await mkdtemp(join(tmpdir(), "investigation-cancel-"));
  const trace = join(dir, "calls.jsonl");
  const patch = join(dir, "cancel.patch.yml");
  await writeFile(
    patch,
    "- insert:\n    - id: fake\n      name: " +
      JSON.stringify(resolve("tests/support/fake-provider.mjs")) +
      "\n    - id: cancel-probe\n      name: " +
      JSON.stringify(resolve("tests/support/cancel-plugin.mjs")) +
      "\n",
  );
  const harness = new DeepSeekHarness({
    profile: "sdk-minimal",
    dshHome: join(dir, "home"),
    processCwd: dir,
    patches: [resolve("profiles/investigation.patch.yml"), patch],
    provider: "investigation-fake",
    model: "fixture",
    maxTokens: 100,
    env: { PATH: process.env.PATH, HOME: dir, INVESTIGATION_TEST_TRACE: trace },
    initializeTimeoutMs: 10000,
    requestTimeoutMs: 10000,
  });
  try {
    const result = await harness.run("cancel after first chunk");
    expect(result.finishReason).toBe("aborted");
    expect((await readFile(trace, "utf8")).trim().split("\n")).toHaveLength(1);
  } finally {
    await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});
