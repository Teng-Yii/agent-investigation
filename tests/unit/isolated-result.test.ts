import { test, expect, vi } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarnessClient } from "@deepseek-ai/dsh-sdk-client";
import * as worker from "../../packages/investigation/src/runtime/isolated-worker";
import {
  ReportValidationError,
  workerErrorPayload,
} from "../../packages/investigation/src/report/issues";
const wait = (...args: any[]) => (worker as any).waitForIsolatedResult(...args);
function client() {
  const close = vi.fn();
  const subscribe = vi.fn(() => ({ next: () => new Promise(() => {}), close }));
  return { subscribe, close };
}
test("SDK child death ends result wait promptly without leaking stderr", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-disconnect-"));
  const bin = join(dir, "fake.mjs");
  await writeFile(
    bin,
    "setTimeout(()=>{process.stderr.write('secret-no-echo');process.exit(7)},50);",
  );
  const sdk = new HarnessClient({
    dshBin: bin,
    dshHome: dir,
    processCwd: dir,
    env: { PATH: process.env.PATH },
  });
  try {
    sdk.start();
    await expect(
      wait(join(dir, "absent.json"), sdk, Date.now() + 60000, () => false),
    ).rejects.toThrow(/^Isolated runtime disconnected before result$/);
  } finally {
    await sdk.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 5000);
test("result file is authoritative; idle events do not establish business completion", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-result-")),
    c = client();
  try {
    const file = join(dir, "result.json");
    await writeFile(file, JSON.stringify({ report: { facts: [] } }));
    expect(await wait(file, c, Date.now() + 1000, () => false)).toEqual({
      facts: [],
    });
    expect(
      c.subscribe.mock.calls[0][0]({
        method: "session.status",
        params: { status: "idle" },
      }),
    ).toBe(false);
    expect(c.close).toHaveBeenCalledOnce();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("already written validation failure survives a closed transport", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-error-")),
    file = join(dir, "result.json");
  const closed = {
    subscribe: () => ({
      next: () => Promise.reject(Error("secret-no-echo")),
      close: () => {},
    }),
  };
  try {
    await writeFile(
      file,
      JSON.stringify(
        workerErrorPayload(
          new ReportValidationError(
            [{ code: "REPORT_STRUCTURE", message: "bad shape" }],
            true,
          ),
        ),
      ),
    );
    await expect(
      wait(file, closed, Date.now() + 1000, () => false),
    ).rejects.toBeInstanceOf(ReportValidationError);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("cancellation and deadline retain distinct outcomes and close subscription", async () => {
  for (const cancelled of [true, false]) {
    const c = client();
    await expect(
      wait(
        "/tmp/nonexistent-investigation-result",
        c,
        Date.now() - 1,
        () => cancelled,
      ),
    ).rejects.toThrow(
      cancelled ? "Investigation cancelled" : "Investigation deadline reached",
    );
    expect(c.close).toHaveBeenCalledOnce();
  }
});
test("committed success remains readable when disconnect races with polling", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-result-race-")),
    file = join(dir, "result.json");
  let disconnect!: (error: Error) => void;
  const close = vi.fn();
  const c = {
    subscribe: () => ({
      next: () =>
        new Promise((_, reject) => {
          disconnect = reject;
        }),
      close,
    }),
  };
  try {
    const waiting = wait(file, c, Date.now() + 60000, () => false);
    await writeFile(
      file,
      JSON.stringify({ report: { facts: [], missing: ["待核验"] } }),
    );
    disconnect(Error("secret-no-echo"));
    expect(await waiting).toEqual({ facts: [], missing: ["待核验"] });
    expect(close).toHaveBeenCalledOnce();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("cancellation during a wait wins over transport-death diagnostics", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-cancel-race-"));
  let cancelled = false;
  let disconnect!: (error: Error) => void;
  const close = vi.fn(),
    c = {
      subscribe: () => ({
        next: () =>
          new Promise((_, reject) => {
            disconnect = reject;
          }),
        close,
      }),
    };
  try {
    const waiting = wait(
      join(dir, "absent.json"),
      c,
      Date.now() + 60000,
      () => cancelled,
    );
    cancelled = true;
    disconnect(Error("secret-no-echo"));
    await expect(waiting).rejects.toThrow("Investigation cancelled");
    expect(close).toHaveBeenCalledOnce();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
