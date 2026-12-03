import { expect, test } from "vitest";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { priceSnapshotFixture } from "../support/deepseek-price-snapshot";
test("manual import requires explicit review and writes a dated audit marker without changing captured prices", async () => {
  const dir = await mkdtemp(join(tmpdir(), "price-import-")),
    input = join(dir, "candidate.json"),
    output = join(dir, "reviewed.json");
  const candidate: any = priceSnapshotFixture();
  delete candidate.review;
  await writeFile(input, JSON.stringify(candidate));
  const run = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [
        resolve("scripts/import-deepseek-prices.mjs"),
        "--input",
        input,
        "--output",
        output,
        ...args,
      ],
      { env: { PATH: process.env.PATH }, encoding: "utf8" },
    );
  try {
    const denied = run();
    expect(denied.status).not.toBe(0);
    expect(denied.stderr).toContain("--confirm-reviewed");
    await expect(readFile(output)).rejects.toThrow();
    const imported = run("--confirm-reviewed");
    expect(imported.status, imported.stderr).toBe(0);
    const saved = JSON.parse(await readFile(output, "utf8"));
    expect(saved.models).toEqual(candidate.models);
    expect(saved.capturedAt).toBe(candidate.capturedAt);
    expect(saved.expiresAt).toBe(candidate.expiresAt);
    expect(saved.review.method).toBe("explicit-cli");
    expect(Date.parse(saved.review.confirmedAt)).toBeGreaterThanOrEqual(
      Date.parse(candidate.capturedAt),
    );
    expect(run("--confirm-reviewed").status).not.toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("launcher rejects missing snapshot before credentials or network access", () => {
  const r = spawnSync(
    process.execPath,
    [
      resolve("scripts/start-demo.mjs"),
      "--real",
      "--allow-paid",
      "--budget-cny",
      "10",
      "--max-calls",
      "1",
    ],
    { cwd: tmpdir(), env: { PATH: process.env.PATH }, encoding: "utf8" },
  );
  expect(r.status).not.toBe(0);
  expect(r.stderr).toContain("--price-snapshot");
});
