import type { PriceManifest } from "./pricing.js";
export function validatePricing(
  prices: PriceManifest,
  mode: "test" | "real",
): void {
  if (prices.environment !== mode)
    throw new Error("Incorrect price environment");
  if (
    prices.unitScale !== 6 ||
    !prices.version ||
    !prices.currency ||
    !prices.source ||
    !Number.isFinite(Date.parse(prices.capturedAt))
  )
    throw new Error("Incomplete price manifest");
  if (
    mode === "real" &&
    prices.billingBasis !== "installer-fixed" &&
    !prices.source.startsWith("https://api-docs.deepseek.com/")
  )
    throw new Error("Official pricing source required");
}
