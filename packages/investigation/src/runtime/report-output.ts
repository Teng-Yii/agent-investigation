import type { ProviderRuntime } from "../provider/deepseek.js";
/** Output allowance only; the full authoritative reservation ceiling is unchanged. */
export function reportOutputLimit(runtime: ProviderRuntime): number {
  if (runtime.mode !== "real") return 2048;
  const ceilings = Object.values(runtime.prices.models).map(
    (m) => m.maxOutputTokens,
  );
  if (
    !ceilings.length ||
    ceilings.some((n) => !Number.isSafeInteger(n) || n < 1)
  )
    throw Error("Invalid report output ceiling");
  return Math.min(4096, ...ceilings);
}
