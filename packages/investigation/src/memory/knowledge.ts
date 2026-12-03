import type { Scope } from "../investigation/types.js";
import { redact } from "../materials/store.js";

// Draft report observations stay in revision history, never in confirmed knowledge.
export function confirmedSummary(scope: Scope, outcome: string): string {
  return redact(
    `已核实结果：${outcome}\n原适用范围：${scope.project} / ${scope.environment} / ${scope.version}；${scope.timeStart} — ${scope.timeEnd}`,
  );
}

// Shared by indexing and the live guard so legacy indexes cannot match hypotheses.
export const confirmedSearchableSql = `(e.outcome || E'\\n' || e.scope::text)`;

export function applicability(source: Scope, current: Scope) {
  return {
    project: source.project,
    environment: source.environment,
    version: source.version,
    currentVersion: current.version,
    versionCompatibility:
      source.version === current.version
        ? ("same_version" as const)
        : ("requires_verification" as const),
  };
}
