import { createHash } from "node:crypto";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Pool } from "pg";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { InstalledModels } from "../../packages/investigation/src/provider/installed.js";
import { loadManagedCatalog } from "../../packages/investigation/src/provider/catalog.js";
import {
  catalogIsMissing,
  installerPresets,
  saveFirstModel,
  setupCredentialEnv,
  setupCredentialFile,
} from "../../packages/investigation/src/provider/setup.js";
import { csrfToken } from "../../packages/investigation/src/team/auth.js";
import { startTeamWorkbench } from "../../packages/investigation/src/team/server.js";

let dir: string, config: string;
const synthetic = "synthetic-key-for-fixture";
const price = {
  inputRate: "2800000",
  outputRate: "3400000",
  cacheReadRate: "0",
  cacheWriteRate: "2800000",
  maxInputTokens: 32768,
  maxOutputTokens: 4096,
  reasoningIncludedInOutput: true,
};
const payload = {
  preset: "gateway",
  model: "fixture",
  baseUrl: "http://127.0.0.1:49011/v1",
  priceSource: "https://example.invalid/prices",
  protocol: "chat-completions",
  currency: "USD",
  apiKey: synthetic,
  price,
  priceConfirmed: true,
  totalAmount: "1.000123",
  runAmount: "0.301",
  maxCalls: 5,
};
const caps = {
  totalAmount: "1",
  runAmount: "0.5",
  maxCalls: 10,
  priceConfirmed: true,
};
const db = { query: async () => ({ rows: [] }) } as unknown as Pool;
const offline = vi.fn(async () => {
  throw Error("unexpected network request");
});
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "model-setup-test-"));
  config = join(dir, "models.json");
  offline.mockClear();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

test("atomically publishes a private scoped credential and validated custom catalog exactly once", async () => {
  const race = await Promise.allSettled([
    saveFirstModel(db, config, payload, offline),
    saveFirstModel(
      db,
      config,
      { ...payload, apiKey: "second-fixture-key", model: "another" },
      offline,
    ),
  ]);
  expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(race.filter((r) => r.status === "rejected")[0]).toMatchObject({
    reason: { code: "CONFLICT" },
  });
  expect(await readdir(dir)).toEqual([setupCredentialFile, "models.json"]);
  const catalog = await loadManagedCatalog(config);
  expect(catalog.routes[0]).toMatchObject({
    vendor: "custom",
    credentialEnv: setupCredentialEnv,
    currency: "USD",
    price,
  });
  expect(catalog.budgets).toEqual({
    USD: { totalUnits: "1000123", runUnits: "301000", maxCalls: 5 },
  });
  expect(JSON.stringify(catalog)).not.toMatch(/fixture-key|synthetic-key/);
  const keyfile = join(dir, setupCredentialFile);
  expect(await readFile(keyfile, "utf8")).toBe(
    setupCredentialEnv +
      "=" +
      (catalog.routes[0].model === "fixture"
        ? synthetic
        : "second-fixture-key") +
      "\n",
  );
  for (const path of [config, keyfile])
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect(offline).not.toHaveBeenCalled();
});

test("recovers an interrupted first setup using its private staging inode without reading or replacing another credential", async () => {
  const pending = join(dir, ".models.json.setup-pending");
  await mkdir(pending, { mode: 0o700 });
  await writeFile(join(pending, "credential"), "discarded-synthetic-value", {
    mode: 0o600,
  });
  await link(join(pending, "credential"), join(dir, setupCredentialFile));
  await writeFile(join(pending, "catalog"), "unfinished");
  await saveFirstModel(db, config, payload, offline);
  expect(await readFile(join(dir, setupCredentialFile), "utf8")).toBe(
    setupCredentialEnv + "=" + synthetic + "\n",
  );
  expect(await readdir(dir)).toEqual([setupCredentialFile, "models.json"]);
});

test("never replaces existing catalogs, dangling links or existing credential files", async () => {
  await symlink(join(dir, "gone"), config);
  expect(await catalogIsMissing(config)).toBe(false);
  await expect(
    saveFirstModel(db, config, payload, offline),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await rm(config);
  const keyfile = join(dir, setupCredentialFile);
  await writeFile(keyfile, "existing fixture\n", { mode: 0o600 });
  await expect(
    saveFirstModel(db, config, payload, offline),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await readFile(keyfile, "utf8")).toBe("existing fixture\n");
  expect(await readdir(dir)).toEqual([setupCredentialFile]);
  await writeFile(config, "old caller data");
  await expect(
    saveFirstModel(db, config, payload, offline),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await readFile(config, "utf8")).toBe("old caller data");
});

test("rejects invalid or missing explicit budgets, pricing, source, or secret controls before publishing", async () => {
  for (const change of [
    { apiKey: undefined },
    { model: synthetic },
    { baseUrl: "https://example.invalid/v1/" + synthetic },
    { apiKey: "ab\nNEW_KEY=example" },
    { credentialEnv: "OTHER_API_KEY" },
    { totalAmount: "0.0000001" },
    { maxCalls: 2147483648 },
    { runAmount: "2" },
    { priceConfirmed: false },
    { price: { ...price, inputRate: "NaN" } },
    { currency: "EUR" },
    { priceSource: "https://user:pass@example.invalid" },
    { protocol: "claude-code" },
    { baseUrl: "https://example.invalid?key=secret" },
    { configPath: "/tmp/custom.json" },
  ])
    await expect(
      saveFirstModel(db, config, { ...payload, ...change }, offline),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  await expect(
    saveFirstModel(
      db,
      config,
      {
        preset: "gpt",
        model: "gpt-4.1",
        price,
        ...caps,
        baseUrl: "https://example.invalid",
      },
      offline,
    ),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  const prior = {
    currency: "USD",
    unit_scale: 6,
    parent_id: null,
    limit_units: "1100000",
    max_calls: 6,
  };
  const store = { query: async () => ({ rows: [prior] }) } as unknown as Pool;
  await expect(
    saveFirstModel(store, config, payload, offline),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await readdir(dir)).toEqual([]);
  expect(offline).not.toHaveBeenCalled();
});

test("only launcher-confirmed references can be used, never exposing arbitrary names or attaching an official key to a custom endpoint", async () => {
  vi.stubEnv(
    "INVESTIGATION_FIRST_SETUP_REFS",
    JSON.stringify(["OPENAI_API_KEY", "NON_PRESET_API_KEY"]),
  );
  const choices = installerPresets();
  expect(
    choices.filter((p) => p.hasExistingCredential).map((p) => p.id),
  ).toEqual(["gpt"]);
  expect(JSON.stringify(choices)).not.toContain("NON_PRESET_API_KEY");
  await expect(
    saveFirstModel(
      db,
      config,
      { preset: "qwen", model: "qwen-plus", price, ...caps },
      offline,
    ),
  ).rejects.toThrow(/输入 API 密钥/);
  vi.stubEnv("INVESTIGATION_FIRST_SETUP_REFS", "malformed");
  expect(installerPresets().every((p) => !p.hasExistingCredential)).toBe(true);
  await expect(
    saveFirstModel(
      db,
      config,
      { preset: "gpt", model: "gpt-4.1", price, ...caps },
      offline,
    ),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  expect(offline).not.toHaveBeenCalled();
  expect(await readdir(dir)).toEqual([]);
});

test("requires enough original-currency budget for the full model call plus the actual rounded closing reserve", async () => {
  // 20 units input (uses highest tier/cache rate), 2048 output at one unit per token => 2068.
  const reviewed = {
    ...price,
    maxInputTokens: 10,
    maxOutputTokens: 2048,
    inputTiers: [
      {
        through: 5,
        inputRate: "1000000",
        outputRate: "1000000",
        cacheReadRate: "0",
        cacheWriteRate: "1000000",
      },
      {
        through: 10,
        inputRate: "1000000",
        outputRate: "1000000",
        cacheReadRate: "0",
        cacheWriteRate: "1000000",
        cacheWrite1hRate: "2000000",
      },
    ],
  };
  // 0.002296 - floor(2296/10) micro-units = 2067; the next micro-unit suffices.
  await expect(
    saveFirstModel(
      db,
      config,
      { ...payload, price: reviewed, runAmount: "0.002296" },
      offline,
    ),
  ).rejects.toThrow(/0\.002297 USD/);
  expect(await readdir(dir)).toEqual([]);
  await expect(
    saveFirstModel(
      db,
      config,
      { ...payload, price: reviewed, runAmount: "0.002297" },
      offline,
    ),
  ).resolves.toEqual({ saved: true });
});
test("official prices use only the public source, fixed API key reference, and fail closed on price failure", async () => {
  vi.stubEnv(
    "INVESTIGATION_FIRST_SETUP_REFS",
    JSON.stringify(["OPENAI_API_KEY"]),
  );
  const official = { preset: "gpt", model: "gpt-4.1", price, ...caps };
  await expect(
    saveFirstModel(db, config, official, offline),
  ).rejects.toMatchObject({ code: "UNAVAILABLE" });
  expect(await readdir(dir)).toEqual([]);
  const page = vi.fn(async (url: string, init?: RequestInit) => {
    expect(url).toBe("https://developers.openai.com/api/docs/pricing");
    expect(init?.credentials).toBe("omit");
    expect(init?.headers).toBeUndefined();
    return new Response("synthetic official page");
  });
  expect(
    await saveFirstModel(db, config, official, page as typeof fetch),
  ).toEqual({ saved: true });
  const {
    routes: [route],
  } = await loadManagedCatalog(config);
  expect(route).toMatchObject({
    credentialEnv: "OPENAI_API_KEY",
    baseUrl: "https://api.openai.com/v1",
    price,
    priceCheck: {
      sha256: createHash("sha256")
        .update("synthetic official page")
        .digest("hex"),
    },
  });
  expect(await readdir(dir)).toEqual(["models.json"]);
});

test("DeepSeek installs verified time-of-use rates, never template rates, without a model call", async () => {
  const row = (...cells: string[]) =>
    "<tr>" + cells.map((val) => "<td>" + val + "</td>").join("") + "</tr>";
  const html =
    "<table>" +
    row("模型", "deepseek-flash") +
    row("百万tokens输入（缓存命中）", "空闲时段", "0.1元") +
    row("高峰时段", "0.2元") +
    row("百万tokens输入（缓存未命中）", "空闲时段", "1元") +
    row("高峰时段", "2元") +
    row("百万tokens输出", "空闲时段", "4元") +
    row("高峰时段", "8元") +
    "</table>北京时间周一至周五（不含中国法定节假日）9:00-12:00、14:00-18:00为高峰时段";
  const page = vi.fn(async () => new Response(html));
  await saveFirstModel(
    db,
    config,
    { preset: "deepseek", model: "deepseek-flash", apiKey: synthetic, ...caps },
    page,
  );
  expect(page).toHaveBeenCalledTimes(1);
  const r = (await loadManagedCatalog(config)).routes[0];
  expect(r.price.outputRate).toBe("8000000");
  expect(r.offPeakPrice?.outputRate).toBe("4000000");
  expect(r.priceVersion).toMatch(/^deepseek-/);
});

const owner = "d".repeat(64),
  member = "e".repeat(64);
const ownerHash = createHash("sha256").update(owner).digest("hex");
async function server(publicOrigin?: string) {
  const pool = {
    query: async (q: string, [hash]: string[]) => ({
      rows: q.includes("team_sessions")
        ? [{ is_admin: hash === ownerHash }]
        : [],
    }),
  } as unknown as Pool;
  return startTeamWorkbench(pool, {
    port: 0,
    root: dirname(dir),
    modelSetupPath: config,
    publicOrigin,
    runner: {
      installation: new InstalledModels(null, {}),
      modelMode: "manual",
      cancel: async () => {},
      run: async () => {
        throw Error("unexpected investigation");
      },
    },
  });
}
test("the setup HTTP boundary requires an authenticated direct local administrator, matching origin, CSRF and JSON", async () => {
  const app = await server();
  const path = app.origin + "/api/team/personal/model-setup";
  const headers = {
    origin: app.origin,
    cookie: "team_session=" + owner,
    "x-csrf-token": csrfToken(owner),
    "content-type": "application/json",
  };
  const post = (changes: Record<string, string> = {}) =>
    fetch(path, {
      method: "POST",
      headers: { ...headers, ...changes },
      body: JSON.stringify(payload),
    });
  try {
    expect((await fetch(path)).status).toBe(401);
    expect(
      (await fetch(path, { headers: { cookie: "team_session=" + member } }))
        .status,
    ).toBe(403);
    for (const other of [
      { origin: "https://example.invalid" },
      { "x-csrf-token": "invalid" },
      { "x-forwarded-for": "127.0.0.1" },
      { forwarded: "for=127.0.0.1" },
    ])
      expect((await post(other as Record<string, string>)).status).toBe(403);
    expect((await post({ "content-type": "text/plain" })).status).toBe(400);
    expect(
      await (await fetch(app.origin + "/api/team/me", { headers })).json(),
    ).toHaveProperty("canSetupModel", true);
    const choices = await (await fetch(path, { headers })).json();
    expect(choices.presets.map((p: { id: string }) => p.id)).toEqual([
      "deepseek",
      "qwen",
      "gpt",
      "claude",
      "claude-code",
      "gateway",
    ]);
    expect(await (await post()).json()).toEqual({ saved: true });
    expect((await post()).status).toBe(409);
    expect((await fetch(path, { headers })).status).toBe(404);
    expect(
      await (await fetch(app.origin + "/api/team/me", { headers })).json(),
    ).not.toHaveProperty("canSetupModel");
  } finally {
    await app.close();
  }
});

test("even direct requests cannot configure a deployment with a public origin", async () => {
  const app = await server("https://example.invalid");
  const url =
    "http://127.0.0.1:" + (app.server.address() as { port: number }).port;
  try {
    const headers = { cookie: "team_session=" + owner };
    expect(
      (await fetch(url + "/api/team/personal/model-setup", { headers })).status,
    ).toBe(403);
    expect(
      await (await fetch(url + "/api/team/me", { headers })).json(),
    ).not.toHaveProperty("canSetupModel");
  } finally {
    await app.close();
  }
});
