import { link, lstat, mkdir, rm, rmdir, writeFile } from "node:fs/promises";
import { withFileLock } from "@deepseek-ai/dsh-atomic-write";
import { basename, dirname, join } from "node:path";
import type { Pool } from "pg";
import {
  createManagedPricing,
  managedRunCapacity,
  reviewOfficialPrice,
} from "../budget/managed-pricing.js";
import { TeamError } from "../team/errors.js";
import {
  parseManagedCatalog,
  routeSelection,
  type ManagedCatalog,
  type ManagedRoute,
} from "./catalog.js";
import { OFFICIAL_PRICE_SOURCE } from "./deepseek-prices.js";
import { installationAccount } from "./installed.js";
import { displayAmount } from "../web/shared/report-summary.js";

export const setupCredentialEnv = "INVESTIGATION_SETUP_API_KEY";
export const setupCredentialFile = "installer-credentials.env";

type Preset = Pick<
  ManagedRoute,
  | "id"
  | "label"
  | "vendor"
  | "protocol"
  | "model"
  | "baseUrl"
  | "currency"
  | "priceSource"
> & {
  credentialEnv?: string;
  maxInputTokens: number;
  maxOutputTokens: number;
};
const claude = {
  vendor: "anthropic",
  model: "claude-sonnet-5-5",
  baseUrl: "https://api.anthropic.com",
  currency: "USD",
  credentialEnv: "ANTHROPIC_API_KEY",
  priceSource: "https://platform.claude.com/docs/en/about-claude/pricing.md",
} as const;
export const setupPresets: Preset[] = [
  {
    id: "deepseek",
    label: "DeepSeek",
    vendor: "deepseek",
    protocol: "anthropic-messages",
    model: "deepseek-flash",
    baseUrl: "https://api.deepseek.com/anthropic",
    currency: "CNY",
    credentialEnv: "DEEPSEEK_API_KEY",
    priceSource: OFFICIAL_PRICE_SOURCE,
    maxInputTokens: 128000,
    maxOutputTokens: 4096,
  },
  {
    id: "qwen",
    label: "通义千问",
    vendor: "qwen",
    protocol: "chat-completions",
    model: "qwen-plus",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    currency: "CNY",
    credentialEnv: "DASHSCOPE_API_KEY",
    priceSource: "https://help.aliyun.com/zh/model-studio/model-pricing.md",
    maxInputTokens: 1048576,
    maxOutputTokens: 4096,
  },
  {
    id: "gpt",
    label: "GPT",
    vendor: "openai",
    protocol: "openai-responses",
    model: "gpt-6-luna",
    baseUrl: "https://api.openai.com/v1",
    currency: "USD",
    credentialEnv: "OPENAI_API_KEY",
    priceSource: "https://developers.openai.com/api/docs/pricing",
    maxInputTokens: 128000,
    maxOutputTokens: 4096,
  },
  {
    id: "claude",
    label: "Claude API",
    protocol: "anthropic-messages",
    ...claude,
    maxInputTokens: 128000,
    maxOutputTokens: 4096,
  },
  {
    id: "claude-code",
    label: "Claude Code",
    protocol: "claude-code",
    ...claude,
    maxInputTokens: 128000,
    maxOutputTokens: 4096,
  },
  {
    id: "gateway",
    label: "自定义兼容网关",
    vendor: "custom",
    protocol: "chat-completions",
    model: "",
    baseUrl: "",
    currency: "USD",
    priceSource: "",
    maxInputTokens: 128000,
    maxOutputTokens: 4096,
  },
];
/** The launcher passes names only. Report availability only for each preset's own fixed reference. */
export function installerPresets() {
  let names: unknown;
  try {
    names = JSON.parse(process.env.INVESTIGATION_FIRST_SETUP_REFS ?? "[]");
  } catch {
    names = [];
  }
  const available = new Set(Array.isArray(names) ? names : []);
  return setupPresets.map((preset) => ({
    ...preset,
    hasExistingCredential:
      !!preset.credentialEnv && available.has(preset.credentialEnv),
  }));
}
function invalid(message: string): never {
  throw new TeamError("INVALID_INPUT", message);
}
function amount(value: unknown) {
  if (
    typeof value !== "string" ||
    !/^(?:0|[1-9]\d{0,18})(?:\.\d{1,6})?$/.test(value)
  )
    invalid("额度须填写原币正数，最多六位小数。");
  const [whole, fraction = ""] = value.split(".");
  const units = BigInt(whole + fraction.padEnd(6, "0"));
  if (units === 0n) invalid("额度必须大于零。");
  return units.toString();
}

async function fileInfo(path: string) {
  // lstat treats a dangling symlink as an existing operator-owned configuration.
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function catalogIsMissing(path: string) {
  return !(await fileInfo(path));
}

async function setupCatalog(
  data: Record<string, unknown>,
  fetcher: typeof fetch,
) {
  const preset = installerPresets().find((p) => p.id === data.preset);
  if (!preset || data.priceConfirmed !== true)
    invalid("请选择模型并确认价格与预算。");
  const { maxInputTokens, maxOutputTokens, hasExistingCredential, ...route } =
    preset;
  const custom = route.vendor === "custom";
  const allowed = [
    "preset",
    "model",
    "apiKey",
    "totalAmount",
    "runAmount",
    "maxCalls",
    "priceConfirmed",
  ];
  if (route.vendor !== "deepseek") allowed.push("price");
  if (custom) allowed.push("baseUrl", "protocol", "currency", "priceSource");
  if (Object.keys(data).some((k) => !allowed.includes(k)))
    invalid("配置包含不支持的字段。");
  if (
    custom &&
    (typeof data.protocol !== "string" ||
      !["chat-completions", "anthropic-messages", "openai-responses"].includes(
        data.protocol,
      ))
  )
    invalid("请选择兼容网关使用的 API 协议。");
  if (custom && !data.apiKey) invalid("自定义网关需要单独输入此端点的密钥。");
  const key = data.apiKey;
  if (!key && !hasExistingCredential)
    invalid("服务未配置此路线的现有密钥，请在密钥栏输入 API 密钥。");
  if (
    key !== undefined &&
    (typeof key !== "string" || !/^[A-Za-z0-9._~+/=:-]{1,8192}$/.test(key))
  )
    invalid("密钥格式不支持，请使用供应商签发的单行 API 密钥。");
  if (
    key &&
    [data.model, data.baseUrl, data.priceSource].some(
      (value) =>
        typeof value === "string" &&
        (value === key || (key.length >= 8 && value.includes(key))),
    )
  )
    invalid("请只在密钥栏填写 API 密钥。");
  if (
    !Number.isInteger(data.maxCalls) ||
    Number(data.maxCalls) < 1 ||
    Number(data.maxCalls) > 2147483647
  )
    invalid("最多调用次数须填写 1 到 2147483647 之间的整数。");
  const totalUnits = amount(data.totalAmount),
    runUnits = amount(data.runAmount);
  if (BigInt(runUnits) > BigInt(totalUnits))
    invalid("单次调查额度不能高于共享总额度。");
  const now = new Date();
  let catalog: ManagedCatalog;
  try {
    const currency = custom ? data.currency : route.currency;
    catalog = parseManagedCatalog({
      version: 1,
      defaultRoute: route.id,
      routes: [
        {
          ...route,
          model: data.model,
          ...(custom
            ? {
                baseUrl: data.baseUrl,
                protocol: data.protocol,
                priceSource: data.priceSource,
                currency,
              }
            : {}),
          credentialEnv: key ? setupCredentialEnv : route.credentialEnv,
          priceVersion: "installer-" + now.getTime(),
          priceCapturedAt: now.toISOString(),
          // The official DeepSeek resolver replaces these four fields before publication.
          price:
            route.vendor === "deepseek"
              ? {
                  inputRate: "0",
                  outputRate: "0",
                  cacheReadRate: "0",
                  cacheWriteRate: "0",
                  maxInputTokens,
                  maxOutputTokens,
                  reasoningIncludedInOutput: true,
                }
              : data.price,
        },
      ],
      budgets: {
        [String(currency)]: { totalUnits, runUnits, maxCalls: data.maxCalls },
      },
    });
  } catch {
    invalid("请核对模型 ID、端点、币种、价格来源、单价和 token 上限。");
  }

  const installed = catalog.routes[0];
  if (!custom) {
    try {
      if (route.vendor === "deepseek") {
        const prices = await createManagedPricing(fetcher)(installed);
        const id = routeSelection(installed).provider + ":" + installed.model;
        installed.price = prices.models[id];
        installed.offPeakPrice = prices.offPeakModels![id];
        installed.priceVersion = prices.version;
        installed.priceCapturedAt = prices.capturedAt;
        installed.priceExpiresAt = prices.expiresAt;
      } else {
        Object.assign(
          installed,
          await reviewOfficialPrice(installed, fetcher, now),
        );
      }
    } catch {
      throw new TeamError(
        "UNAVAILABLE",
        "未能核验供应商公开价格页，请核对模型 ID 和本机网络后重试。",
      );
    }
  }
  return { catalog: parseManagedCatalog(catalog), key };
}

export async function saveFirstModel(
  pool: Pick<Pool, "query">,
  path: string,
  data: Record<string, unknown>,
  fetcher: typeof fetch = fetch,
) {
  if (!(await catalogIsMissing(path)))
    throw new TeamError("CONFLICT", "已有安装配置，请刷新页面。");
  const { catalog, key } = await setupCatalog(data, fetcher);
  const currency = catalog.routes[0].currency;
  const caps = catalog.budgets[currency]!;
  let reservation: bigint;
  try {
    reservation = managedRunCapacity(catalog.routes[0]).maximumPerCall.units;
  } catch {
    invalid("价格或预留输出 token 上限无法覆盖工作台的单次调用。");
  }
  const run = BigInt(caps.runUnits);
  if (run - run / 10n < reservation) {
    // The investigation account reserves floor(limit / 10) for closing.
    const minimum = reservation + (reservation - 1n) / 9n;
    invalid(
      "按当前价格，一次模型调用需预留 " +
        displayAmount(reservation.toString()) +
        " " +
        currency +
        "。计入 10% 的调查收尾预留后，单次调查额度至少须为 " +
        displayAmount(minimum.toString()) +
        " " +
        currency +
        "，总额度也须覆盖此金额。",
    );
  }
  const prior = (
    await pool.query(
      "SELECT currency,unit_scale,parent_id,limit_units,max_calls FROM budget_accounts WHERE id=$1",
      [installationAccount(currency)],
    )
  ).rows[0];
  if (
    prior &&
    (prior.currency !== currency ||
      prior.unit_scale !== 6 ||
      prior.parent_id !== null ||
      prior.max_calls === null ||
      BigInt(prior.limit_units) > BigInt(caps.totalUnits) ||
      prior.max_calls > caps.maxCalls)
  )
    throw new TeamError(
      "CONFLICT",
      "此币种已有共享预算账户。请核对历史总额度和调用次数后再配置，首次配置不能降低原有上限。",
    );

  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // The existing pricing editor cooperates on this same per-catalog lock.
  return withFileLock(path, async () => {
    if (!(await catalogIsMissing(path)))
      throw new TeamError("CONFLICT", "已有安装配置，请刷新页面。");
    const stage = join(dir, "." + basename(path) + ".setup-pending");
    await mkdir(stage, { recursive: true, mode: 0o700 });
    const stat = await lstat(stage);
    if (!stat.isDirectory() || (stat.mode & 0o077) !== 0)
      throw new TeamError("CONFLICT", "首次配置暂存目录的类型或权限不正确。");
    const stagedCatalog = join(stage, "catalog"),
      stagedKey = join(stage, "credential");
    const credentials = join(dir, setupCredentialFile);
    const pendingKey = await fileInfo(stagedKey),
      currentKey = await fileInfo(credentials);
    // A killed installer can leave its own hard link behind before catalog publication.
    // Only reclaim the inode vouched for by this private transaction directory.
    if (
      pendingKey?.isFile() &&
      currentKey?.isFile() &&
      pendingKey.ino === currentKey.ino &&
      pendingKey.dev === currentKey.dev
    )
      await rm(credentials);
    await rm(stagedCatalog, { force: true });
    await rm(stagedKey, { force: true });
    let linkedCredential = false,
      published = false;
    try {
      await writeFile(stagedCatalog, JSON.stringify(catalog, null, 2) + "\n", {
        flag: "wx",
        mode: 0o600,
      });
      if (key) {
        await writeFile(stagedKey, setupCredentialEnv + "=" + key + "\n", {
          flag: "wx",
          mode: 0o600,
        });
        await link(stagedKey, credentials);
        linkedCredential = true;
      }
      // This no-overwrite link is the single point at which the launcher can see the new installation.
      await link(stagedCatalog, path);
      published = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        throw new TeamError(
          "CONFLICT",
          "目标配置或本机凭据文件已存在，请刷新页面或核对原文件。",
        );
      throw error;
    } finally {
      if (linkedCredential && !published) await rm(credentials);
      await rm(stagedKey, { force: true });
      await rm(stagedCatalog, { force: true });
      await rmdir(stage);
    }
    return { saved: true };
  });
}
