import { readFile } from "node:fs/promises";
export const OFFICIAL_PRICE_SOURCE =
  "https://api-docs.deepseek.com/zh-cn/quick_start/pricing/";
export interface DeepSeekPriceSnapshot {
  version: string;
  source: string;
  currency: "CNY";
  capturedAt: string;
  expiresAt: string;
  review: { method: "explicit-cli"; confirmedAt: string };
  models: Record<
    string,
    {
      contextWindow: number;
      maxOutputTokens: number;
      // CNY per million tokens, decimal strings (at most six decimal places).
      peakCNYRates: { input: string; cacheRead: string; output: string };
    }
  >;
}
export function cnyRateUnits(value: unknown): string {
  if (typeof value !== "string" || !/^\d{1,6}(\.\d{1,6})?$/.test(value))
    throw Error("Invalid price rate: positive decimal CNY required");
  const [whole, fraction = ""] = value.split(".");
  const units = BigInt(whole) * 1000000n + BigInt(fraction.padEnd(6, "0"));
  if (units <= 0n) throw Error("Invalid price rate: must be positive");
  return units.toString();
}
function timestamp(value: unknown): number {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(value)
  )
    return NaN;
  const parsed = Date.parse(value);
  if (
    !Number.isFinite(parsed) ||
    new Date(parsed).toISOString().replace(".000Z", "Z") !==
      value.replace(".000Z", "Z")
  )
    return NaN;
  return parsed;
}
export function validatePriceSnapshot(
  value: unknown,
  now = new Date(),
): DeepSeekPriceSnapshot {
  const s = value as DeepSeekPriceSnapshot | undefined;
  const captured = timestamp(s?.capturedAt),
    expires = timestamp(s?.expiresAt),
    current = now.getTime();
  if (
    !Number.isFinite(current) ||
    !Number.isFinite(captured) ||
    !Number.isFinite(expires) ||
    captured > current ||
    expires <= captured ||
    expires - captured > 24 * 60 * 60 * 1000
  )
    throw Error(
      "Invalid price snapshot timestamps; maximum validity is 24 hours from capture",
    );
  if (expires <= current)
    throw Error(
      "Official price snapshot expired; recheck pricing and explicitly import a reviewed snapshot",
    );
  if (
    !s ||
    s.source !== OFFICIAL_PRICE_SOURCE ||
    s.currency !== "CNY" ||
    typeof s.version !== "string" ||
    !/^[a-zA-Z0-9._-]{1,100}$/.test(s.version)
  )
    throw Error("Invalid price snapshot official source, currency or version");
  const confirmed = timestamp(s.review?.confirmedAt);
  if (
    s.review?.method !== "explicit-cli" ||
    !Number.isFinite(confirmed) ||
    confirmed < captured ||
    confirmed > current
  )
    throw Error("Price snapshot requires explicit review before paid use");
  if (
    !s.models ||
    typeof s.models !== "object" ||
    Array.isArray(s.models) ||
    Object.keys(s.models).length === 0
  )
    throw Error("Missing price snapshot models");
  for (const [id, m] of Object.entries(s.models)) {
    if (
      !["deepseek-flash", "deepseek-v4-pro"].includes(id) ||
      !m ||
      !Number.isSafeInteger(m.contextWindow) ||
      m.contextWindow <= 0 ||
      m.contextWindow > 1048576 ||
      !Number.isSafeInteger(m.maxOutputTokens) ||
      m.maxOutputTokens < 2048 ||
      m.maxOutputTokens > 393216
    )
      throw Error("Invalid price snapshot model capacity");
    const input = BigInt(cnyRateUnits(m.peakCNYRates?.input));
    const cache = BigInt(cnyRateUnits(m.peakCNYRates?.cacheRead));
    cnyRateUnits(m.peakCNYRates?.output);
    if (cache > input) throw Error("Invalid price snapshot cache rate");
  }
  return s;
}
export async function loadPriceSnapshot(
  path: string,
  now = new Date(),
): Promise<DeepSeekPriceSnapshot> {
  let data: unknown;
  try {
    data = JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw Error("Price snapshot file is missing or invalid JSON");
  }
  return validatePriceSnapshot(data, now);
}
