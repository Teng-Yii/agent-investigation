import type { ModelSelection } from "../runtime/port.js";
import type { Money } from "../budget/types.js";
export interface ModelCapability {
  id: string;
  selection: ModelSelection;
  qualityTier: number;
  qualified: boolean;
  maximumPerCall: Money;
  qualification?: "fixture" | "verified" | "installed";
}
export function selectionKey(s: ModelSelection): string {
  return `${s.provider}:${s.model}:${s.effort ?? ""}`;
}
export function qualifiedCapabilities(
  values: ModelCapability[],
  currency: string,
): ModelCapability[] {
  return values
    .filter(
      (c) =>
        c.qualified &&
        c.maximumPerCall.currency === currency &&
        c.maximumPerCall.units >= 0n &&
        Number.isSafeInteger(c.qualityTier),
    )
    .sort((a, b) =>
      a.maximumPerCall.units < b.maximumPerCall.units
        ? -1
        : a.maximumPerCall.units > b.maximumPerCall.units
          ? 1
          : b.qualityTier - a.qualityTier || a.id.localeCompare(b.id),
    );
}
