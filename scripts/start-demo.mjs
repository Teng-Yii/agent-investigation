import { sourceEnvironment } from "../packages/investigation/dist/sources/config.js";
import { TeamAuth } from "../packages/investigation/dist/team/auth.js";
import { loadPriceSnapshot } from "../packages/investigation/dist/provider/deepseek-prices.js";
import { localPorts, teamDatabase } from "./local-options.mjs";
import { applyTrackedMigrations } from "./migrations.mjs";
import {
  parseRealAuthorization,
  buildRealConfig,
  discoverModels,
  realProviderPatch,
} from "../packages/investigation/dist/provider/deepseek.js";
import {
  loadProjectEnvironment,
  localPostgresEnvironment,
  providerEnvironment,
} from "../packages/investigation/dist/config/environment.js";
import { DeepSeekHarness } from "@deepseek-ai/dsh-sdk-client";
import { Pool } from "pg";
import { mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { installedEnvironment } from "./installed-environment.mjs";
import { runThroughFirstSetup } from "./first-setup-reload.mjs";
import { setupPresets } from "../packages/investigation/dist/provider/setup.js";
import {
  loadManagedCatalog,
  managedProviderPatch,
} from "../packages/investigation/dist/provider/catalog.js";
import {
  installationConfig,
  syncInstallationBudgets,
} from "../packages/investigation/dist/provider/installed.js";
import { zipSync, strToU8 } from "fflate";
const real = process.argv.includes("--real");
const team = process.argv.includes("--team");
const managed =
  team &&
  !real &&
  !process.argv.includes("--demo") &&
  (process.argv.includes("--managed") || process.argv.includes("--persistent"));
const periodIndex = process.argv.indexOf("--team-period");
const teamPeriod = periodIndex >= 0 ? process.argv[periodIndex + 1] : undefined;
if (team && real && (!teamPeriod || !/^[a-zA-Z0-9_-]{1,80}$/.test(teamPeriod)))
  throw Error(
    "Team real mode requires --team-period matching an existing authorized budget period",
  );
const authorization = real
  ? parseRealAuthorization(process.argv.slice(2))
  : undefined;
const lab = process.argv.includes("--lab");
if (lab && (real || team || process.argv.includes("--e2e")))
  throw Error("--lab runs the simulated single-user lab only");
const persistent = real || lab || process.argv.includes("--persistent");
if (persistent && process.argv.includes("--e2e"))
  throw Error("Persistent and E2E modes cannot be combined");
const e2e = process.argv.includes("--e2e"),
  root = process.cwd(),
  dbName =
    teamDatabase(process.argv.slice(2), team, real, e2e) ??
    (real
      ? "investigation_real"
      : e2e
        ? "investigation_e2e"
        : lab
          ? "investigation_lab"
          : persistent
            ? "investigation_local"
            : "investigation_demo"),
  { dbPort, port } = localPorts(
    process.argv.slice(2),
    persistent,
    real,
    e2e,
    lab,
  ),
  dir = resolve(
    ".runtime",
    real
      ? "real"
      : e2e
        ? "e2e"
        : lab
          ? "lab"
          : persistent
            ? "persistent"
            : "demo",
  );
let providerConfig;
let catalog = null;
let configProblem;
let credentials = {};
const configPath = resolve(
  process.env.INVESTIGATION_MODELS_FILE || installationConfig,
);
const localPersonal =
  (managed ||
    (team &&
      !real &&
      process.argv.includes("--demo") &&
      process.argv.includes("--local-personal"))) &&
  !process.env.TEAM_PUBLIC_ORIGIN &&
  !process.argv.includes("--require-login") &&
  (!e2e || process.argv.includes("--local-personal"));
let firstSetup = false;
if (managed) {
  try {
    catalog = await loadManagedCatalog(configPath);
  } catch (error) {
    if (error.code === "ENOENT") {
      firstSetup = !process.env.TEAM_PUBLIC_ORIGIN;
    } else {
      configProblem =
        "模型安装配置无法读取或校验失败，请安装者运行 npm run config:check。";
      console.error(configProblem);
    }
  }
  if (firstSetup && !process.argv.includes("--setup-worker")) {
    process.exit(
      await runThroughFirstSetup(
        process.argv[1],
        process.argv.slice(2),
        configPath,
      ),
    );
  }
  if (catalog) {
    credentials = await installedEnvironment(
      root,
      configPath,
      catalog,
      process.env,
      !e2e,
    );
  }
}
if (real) {
  const snapshotFlag = process.argv.indexOf("--price-snapshot");
  const snapshotPath =
    snapshotFlag < 0 ? undefined : process.argv[snapshotFlag + 1];
  if (!snapshotPath || snapshotPath.startsWith("--"))
    throw Error(
      "Explicit --price-snapshot FILE required; import reviewed official pricing before paid launch",
    );
  const snapshot = await loadPriceSnapshot(resolve(root, snapshotPath));
  await loadProjectEnvironment(root);
  const keyEnvironment = providerEnvironment(process.env, "real");
  const listing = await discoverModels(keyEnvironment.DEEPSEEK_API_KEY);
  providerConfig = buildRealConfig(listing, authorization, snapshot);
  providerConfig.authorization = {
    ...authorization,
    accountId: team ? "team-" + teamPeriod : "deepseek-session-" + randomUUID(),
    expiresAt: new Date(
      Math.min(
        Date.now() + 60 * 60 * 1000,
        Date.parse(providerConfig.priceExpiresAt),
      ),
    ).toISOString(),
  };
}
await mkdir(dir, { recursive: true });
const admin = new Pool({
  host: "127.0.0.1",
  port: dbPort,
  user: process.env.PGUSER || "postgres",
  database: "postgres",
});
try {
  if (
    !(await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [dbName]))
      .rowCount
  )
    await admin.query("CREATE DATABASE " + dbName);
} finally {
  await admin.end();
}
const pool = new Pool({
  host: "127.0.0.1",
  port: dbPort,
  user: process.env.PGUSER || "postgres",
  database: dbName,
});
const ownership = await pool.connect();
if (
  !(
    await ownership.query(
      "SELECT pg_try_advisory_lock(hashtext('investigation-workbench-owner')) AS locked",
    )
  ).rows[0].locked
) {
  ownership.release();
  await pool.end();
  throw Error("This demo database is already owned by another runtime");
}
try {
  await applyTrackedMigrations(ownership);
  if (real && team) {
    const existing = (
      await ownership.query(
        "SELECT b.* FROM team_budget_periods p JOIN budget_accounts b ON b.id=p.account_id WHERE p.period=$1 FOR UPDATE",
        [teamPeriod],
      )
    ).rows[0];
    if (
      !existing ||
      existing.id !== providerConfig.authorization.accountId ||
      existing.limit_units !== authorization.totalUnits ||
      existing.max_calls !== authorization.maxCalls ||
      existing.frozen ||
      existing.closed
    )
      throw Error(
        "Team period must exist and match explicit lifetime caps; start never creates or resets a period",
      );
    await ownership.query(
      "UPDATE budget_accounts SET authorization_expires_at=$2 WHERE id=$1",
      [existing.id, providerConfig.authorization.expiresAt],
    );
  }
  if (real && !team) {
    await ownership.query(
      "INSERT INTO budget_accounts(id,currency,unit_scale,limit_units,closing_units,max_calls,authorization_expires_at) VALUES($1,$2,6,$3,$4,$5,$6)",
      [
        providerConfig.authorization.accountId,
        "CNY",
        authorization.totalUnits,
        (BigInt(authorization.totalUnits) / 10n).toString(),
        authorization.maxCalls,
        providerConfig.authorization.expiresAt,
      ],
    );
  }
  if (e2e && !process.argv.includes("--resume-workspace"))
    await ownership.query(
      "TRUNCATE materials,budget_accounts,skill_versions,workbench_events CASCADE",
    );
  if (team && e2e && !process.argv.includes("--resume-workspace")) {
    if (dbName !== "investigation_e2e")
      throw Error("Refuse team test setup outside the E2E database");
    await ownership.query("TRUNCATE team_users CASCADE");
    await new TeamAuth(pool).bootstrap(
      "testadmin",
      "测试管理员",
      "Synthetic-team-test-42",
    );
  }
  if (catalog) await syncInstallationBudgets(ownership, catalog);
} catch (error) {
  ownership.release();
  await pool.end();
  if (real)
    // eslint-disable-next-line preserve-caught-error -- the cause may contain credentials
    throw Error(
      "Real launcher failed; credential values are not included in diagnostics",
    );
  throw error;
}
await writeFile(
  ".runtime/slow-sql.zip",
  zipSync({
    "SKILL.md": strToU8(
      await readFile("examples/skills/slow-sql/SKILL.md", "utf8"),
    ),
    "references/checklist.md": strToU8(
      await readFile(
        "examples/skills/slow-sql/references/checklist.md",
        "utf8",
      ),
    ),
  }),
);
const ready = resolve(dir, "ready");
await rm(ready, { force: true });
const patch = resolve(dir, "web.patch.yml");
await writeFile(
  patch,
  (managed
    ? catalog
      ? managedProviderPatch(catalog)
      : ""
    : real
      ? realProviderPatch()
      : "- insert:\n    - id: local-demo-provider\n      name: " +
        JSON.stringify(resolve("packages/investigation/demo/provider.mjs")) +
        "\n") +
    "- insert:\n    - id: investigation-web\n      name: " +
    JSON.stringify(resolve("packages/investigation/dist/web/plugin.js")) +
    "\n",
);
const harness = new DeepSeekHarness({
  profile: "sdk-minimal",
  dshHome: resolve(dir, "dsh-home"),
  processCwd: dir,
  patches: [
    resolve("profiles/investigation.patch.yml"),
    resolve("profiles/context-native.patch.yml"),
    patch,
  ],
  env: {
    ...sourceEnvironment(process.env),
    ...localPostgresEnvironment(),
    ...(localPersonal
      ? {
          INVESTIGATION_LOCAL_PERSONAL: "1",
          ...(process.env.INVESTIGATION_PERSONAL_OWNER
            ? {
                INVESTIGATION_PERSONAL_OWNER:
                  process.env.INVESTIGATION_PERSONAL_OWNER,
              }
            : {}),
        }
      : {}),
    ...(managed
      ? {
          ...credentials,
          INVESTIGATION_INSTALLED_CATALOG: JSON.stringify(catalog),
          ...(firstSetup
            ? {
                INVESTIGATION_FIRST_SETUP_PATH: configPath,
                INVESTIGATION_FIRST_SETUP_REFS: JSON.stringify(
                  setupPresets
                    .map((p) => p.credentialEnv)
                    .filter((name) => name && process.env[name]?.trim()),
                ),
              }
            : {}),
          ...(process.env.INVESTIGATION_MODELS_FILE
            ? {
                INVESTIGATION_INSTALL_LABEL:
                  "INVESTIGATION_MODELS_FILE · " +
                  basename(process.env.INVESTIGATION_MODELS_FILE),
              }
            : {}),
          ...(configProblem
            ? { INVESTIGATION_INSTALL_PROBLEM: configProblem }
            : {}),
        }
      : {}),
    ...providerEnvironment(process.env, real ? "real" : "demo"),
    ...(real
      ? {
          INVESTIGATION_PROVIDER_MODE: "real",
          INVESTIGATION_PROVIDER_CONFIG: JSON.stringify(
            providerConfig,
            (_, v) => (typeof v === "bigint" ? v.toString() : v),
          ),
        }
      : {}),
    PATH: process.env.PATH,
    HOME: dir,
    XDG_CONFIG_HOME: resolve(dir, "config"),
    XDG_CACHE_HOME: resolve(dir, "cache"),
    XDG_STATE_HOME: resolve(dir, "state"),
    INVESTIGATION_TEAM_MODE: team ? "1" : "0",
    ...(team && process.env.TEAM_PUBLIC_ORIGIN
      ? { TEAM_PUBLIC_ORIGIN: process.env.TEAM_PUBLIC_ORIGIN }
      : {}),
    ...(team && process.env.INVESTIGATION_LAB_PORT
      ? { INVESTIGATION_LAB_PORT: process.env.INVESTIGATION_LAB_PORT }
      : {}),
    INVESTIGATION_DB_NAME: dbName,
    INVESTIGATION_DB_PORT: String(dbPort),
    INVESTIGATION_PORT: String(port),
    INVESTIGATION_ROOT: root,
    INVESTIGATION_RUNTIME_DIR: dir,
    INVESTIGATION_READY_FILE: ready,
    ACP_AUTO_UPDATE: "0",
    BILI_ADVISORY_CHECK: "0",
    BILI_SQLITE_AUTO_DOWNLOAD: "0",
    BILI_REPLAY_RETRY_MAX: "1",
  },
});
process.once("SIGINT", async () => {
  await harness.close();
  ownership.release();
  await pool.end();
  process.exit(0);
});
process.once("SIGTERM", async () => {
  await harness.close();
  ownership.release();
  await pool.end();
  process.exit(0);
});
try {
  await harness.start();
  let up = false;
  for (let i = 0; i < 100; i++) {
    try {
      await readFile(ready);
      up = true;
      break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!up) {
    await harness.close();
    throw Error("Workbench startup did not become ready");
  }
  console.log(
    `Local ${managed ? "installed" : real ? "REAL (authorized cap active)" : "demo"} workbench: http://127.0.0.1:${port}`,
  );
} catch (error) {
  await harness.close();
  ownership.release();
  await pool.end();
  if (real)
    // eslint-disable-next-line preserve-caught-error -- the cause may contain credentials
    throw Error(
      "Real launcher failed; credential values are not included in diagnostics",
    );
  throw error;
}
