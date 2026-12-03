import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { ModelPrice } from "../budget/pricing.js";

export type ManagedProtocol =
  | "openai-responses"
  | "chat-completions"
  | "anthropic-messages"
  | "claude-code";
export type ManagedCurrency = "USD" | "CNY";
export interface ManagedRoute {
  id: string;
  label: string;
  protocol: ManagedProtocol;
  vendor: "deepseek" | "qwen" | "openai" | "anthropic" | "custom";
  model: string;
  baseUrl: string;
  credentialEnv: string;
  currency: ManagedCurrency;
  price: ModelPrice;
  priceVersion: string;
  priceSource: string;
  priceCapturedAt: string;
  priceExpiresAt?: string;
  offPeakPrice?: ModelPrice;
  priceCheck?: { url: string; sha256: string };
}
export interface CurrencyBudget {
  totalUnits: string;
  maxCalls: number;
  runUnits: string;
}
export interface ManagedCatalog {
  version: 1;
  defaultRoute: string;
  routes: ManagedRoute[];
  budgets: Partial<Record<ManagedCurrency, CurrencyBudget>>;
}

function invalid(where: string): never {
  throw Error("模型配置无效：" + where);
}
type Obj = Record<string, unknown>;
function fields(v: unknown, allowed: string[], where: string): Obj {
  if (
    !v ||
    typeof v !== "object" ||
    Array.isArray(v) ||
    Object.keys(v).some((k) => !allowed.includes(k))
  )
    invalid(where);
  return v as Obj;
}
function str(value: unknown, where: string, re: RegExp) {
  if (typeof value !== "string" || !re.test(value)) invalid(where);
  return value;
}
function integer(value: unknown, where: string, min = 1) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min)
    invalid(where);
  return value;
}
function choice<T extends string>(
  value: unknown,
  options: readonly T[],
  where: string,
): T {
  if (!options.includes(value as T)) invalid(where);
  return value as T;
}
function base(value: unknown, where: string, loopback = false) {
  const raw = str(value, where, /^https?:\/\/[^\s]{1,1000}$/);
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return invalid(where);
  }
  if (
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    (u.protocol !== "https:" &&
      !(loopback && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)))
  )
    invalid(where);
  return u.href.replace(/\/$/, "");
}
function stamp(value: unknown, where: string) {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d\d-\d\dT/.test(value) ||
    !Number.isFinite(Date.parse(value))
  )
    invalid(where);
  return new Date(value).toISOString();
}
function price(value: unknown): ModelPrice {
  const m = fields(
    value,
    [
      "inputRate",
      "outputRate",
      "cacheReadRate",
      "cacheWriteRate",
      "cacheWrite1hRate",
      "inputTiers",
      "maxInputTokens",
      "maxOutputTokens",
      "reservationOutputTokens",
      "reasoningIncludedInOutput",
    ],
    "price",
  );
  const rate = (k: string) => str(m[k], k, /^(?:0|[1-9]\d{0,14})$/);
  if (m.reasoningIncludedInOutput !== true)
    invalid("reasoningIncludedInOutput");
  const maxOutputTokens = integer(m.maxOutputTokens, "maxOutputTokens", 2048);
  const reservation =
    m.reservationOutputTokens === undefined
      ? undefined
      : integer(m.reservationOutputTokens, "reservationOutputTokens", 2048);
  if (reservation !== undefined && reservation > maxOutputTokens)
    invalid("reservationOutputTokens");
  const maxInputTokens = integer(m.maxInputTokens, "maxInputTokens");
  const rates = [
    "inputRate",
    "outputRate",
    "cacheReadRate",
    "cacheWriteRate",
  ] as const;
  let through = 0;
  const inputTiers =
    m.inputTiers === undefined
      ? undefined
      : Array.isArray(m.inputTiers) && m.inputTiers.length > 0
        ? m.inputTiers.map((value) => {
            const tier = fields(
              value,
              ["through", ...rates, "cacheWrite1hRate"],
              "inputTiers",
            );
            through = integer(tier.through, "inputTiers.through", through + 1);
            return {
              through,
              inputRate: str(tier.inputRate, "inputRate", /^\d{1,15}$/),
              outputRate: str(tier.outputRate, "outputRate", /^\d{1,15}$/),
              cacheReadRate: str(
                tier.cacheReadRate,
                "cacheReadRate",
                /^\d{1,15}$/,
              ),
              cacheWriteRate: str(
                tier.cacheWriteRate,
                "cacheWriteRate",
                /^\d{1,15}$/,
              ),
              ...(tier.cacheWrite1hRate === undefined
                ? {}
                : {
                    cacheWrite1hRate: str(
                      tier.cacheWrite1hRate,
                      "cacheWrite1hRate",
                      /^\d{1,15}$/,
                    ),
                  }),
            };
          })
        : invalid("inputTiers");
  if (inputTiers && through !== maxInputTokens) invalid("inputTiers.through");
  return {
    inputRate: rate("inputRate"),
    outputRate: rate("outputRate"),
    cacheReadRate: rate("cacheReadRate"),
    cacheWriteRate: rate("cacheWriteRate"),
    maxInputTokens,
    maxOutputTokens,
    reasoningIncludedInOutput: true,
    ...(inputTiers ? { inputTiers } : {}),
    ...(m.cacheWrite1hRate === undefined
      ? {}
      : { cacheWrite1hRate: rate("cacheWrite1hRate") }),
    ...(reservation === undefined
      ? {}
      : { reservationOutputTokens: reservation }),
  };
}
const units = /^[1-9]\d{0,24}$/;
export function parseManagedCatalog(raw: unknown): ManagedCatalog {
  const c = fields(
    raw,
    ["version", "defaultRoute", "routes", "budgets"],
    "目录字段",
  );
  if (
    c.version !== 1 ||
    !Array.isArray(c.routes) ||
    !c.routes.length ||
    c.routes.length > 64
  )
    invalid("version/routes");
  const budgets: ManagedCatalog["budgets"] = {};
  for (const [k, v] of Object.entries(
    fields(c.budgets, ["CNY", "USD"], "budgets"),
  )) {
    const b = fields(v, ["totalUnits", "runUnits", "maxCalls"], "budgets." + k);
    const totalUnits = str(b.totalUnits, "totalUnits", units),
      runUnits = str(b.runUnits, "runUnits", units);
    if (BigInt(runUnits) > BigInt(totalUnits)) invalid("runUnits");
    budgets[k as ManagedCurrency] = {
      totalUnits,
      runUnits,
      maxCalls: integer(b.maxCalls, "maxCalls"),
    };
  }
  const routes = c.routes.map((v): ManagedRoute => {
    const r = fields(
      v,
      [
        "id",
        "label",
        "model",
        "protocol",
        "vendor",
        "baseUrl",
        "credentialEnv",
        "currency",
        "price",
        "priceVersion",
        "priceSource",
        "priceCapturedAt",
        "priceExpiresAt",
        "offPeakPrice",
        "priceCheck",
      ],
      "route",
    );
    const id = str(r.id, "route.id", /^[a-z][a-z0-9-]{0,47}$/);
    const protocol = choice(
      r.protocol,
      [
        "openai-responses",
        "chat-completions",
        "anthropic-messages",
        "claude-code",
      ] as const,
      id + ".protocol",
    );
    const vendor = choice(
      r.vendor,
      ["deepseek", "openai", "qwen", "anthropic", "custom"] as const,
      id + ".vendor",
    );
    const currency = choice(
      r.currency,
      ["CNY", "USD"] as const,
      id + ".currency",
    );
    if (
      !budgets[currency] ||
      (r.offPeakPrice && vendor !== "deepseek") ||
      (protocol === "claude-code" &&
        vendor !== "anthropic" &&
        vendor !== "custom")
    )
      invalid(id);
    const credentialEnv = str(
      r.credentialEnv,
      id + ".credentialEnv",
      /^[A-Z][A-Z0-9_]{1,110}(?:_API_KEY|_TOKEN|_KEY)$/,
    );
    const priceSource = base(
      r.priceSource,
      id + ".priceSource",
      vendor === "custom",
    );
    const priceCapturedAt = stamp(r.priceCapturedAt, id + ".priceCapturedAt");
    const priceExpiresAt =
      r.priceExpiresAt === undefined
        ? undefined
        : stamp(r.priceExpiresAt, id + ".priceExpiresAt");
    if (
      priceExpiresAt &&
      Date.parse(priceExpiresAt) <= Date.parse(priceCapturedAt)
    )
      invalid(id + ".priceExpiresAt");
    let priceCheck: ManagedRoute["priceCheck"];
    if (r.priceCheck !== undefined) {
      const p = fields(r.priceCheck, ["url", "sha256"], "priceCheck");
      priceCheck = {
        url: base(p.url, "priceCheck.url"),
        sha256: str(p.sha256, "priceCheck.sha256", /^[a-f0-9]{64}$/),
      };
    }
    return {
      id,
      protocol,
      currency,
      vendor,
      credentialEnv,
      priceSource,
      priceCapturedAt,
      priceExpiresAt,
      priceCheck,
      label: str(r.label, id + ".label", /^[^\p{Cc}]{1,80}$/u),
      model: str(
        r.model,
        id + ".model",
        /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/,
      ),
      baseUrl: base(r.baseUrl, id + ".baseUrl", true),
      priceVersion: str(
        r.priceVersion,
        id + ".priceVersion",
        /^[\w.-]{1,100}$/,
      ),
      price: price(r.price),
      ...(r.offPeakPrice ? { offPeakPrice: price(r.offPeakPrice) } : {}),
    };
  });
  const ids = new Set(routes.map((r) => r.id));
  if (
    ids.size !== routes.length ||
    typeof c.defaultRoute !== "string" ||
    !ids.has(c.defaultRoute)
  )
    invalid("defaultRoute/重复 id");
  return { version: 1, defaultRoute: c.defaultRoute, routes, budgets };
}
export async function loadManagedCatalog(path: string) {
  let config: unknown;
  try {
    config = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw error;
    // eslint-disable-next-line preserve-caught-error -- malformed JSON snippets may contain a credential.
    throw Error("无法读取模型配置 JSON");
  }
  return parseManagedCatalog(config);
}
export function routeSelection(route: ManagedRoute) {
  return { provider: "investigation-" + route.id, model: route.model };
}
export function managedCredentials(
  catalog: ManagedCatalog,
  env: NodeJS.ProcessEnv,
) {
  const out: Record<string, string> = {};
  for (const route of catalog.routes)
    if (env[route.credentialEnv]?.trim())
      out[route.credentialEnv] = env[route.credentialEnv]!;
  return out;
}
export function managedProviderPatch(catalog: ManagedCatalog) {
  const file = fileURLToPath(new URL("./managed-adapter.js", import.meta.url));
  return (
    "- insert:\n    - id: investigation-managed-models\n      name: " +
    JSON.stringify(file) +
    "\n      config: " +
    JSON.stringify(catalog) +
    "\n"
  );
}
