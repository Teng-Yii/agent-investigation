import type { Scope } from "./types.js";
import { redact } from "../materials/redaction.js";
const strings = [
  "project",
  "environment",
  "version",
  "timeStart",
  "timeEnd",
] as const;
const keys = new Set<string>([...strings, "revision"]);
export function scopeReady(value: unknown): value is Scope {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const scope = value as Scope;
  return (
    Object.keys(scope).every((key) => keys.has(key)) &&
    strings.every(
      (key) =>
        typeof scope[key] === "string" &&
        scope[key].trim().length > 0 &&
        scope[key].length <= 200,
    ) &&
    Number.isSafeInteger(scope.revision) &&
    scope.revision > 0 &&
    Number.isFinite(Date.parse(scope.timeStart)) &&
    Number.isFinite(Date.parse(scope.timeEnd)) &&
    Date.parse(scope.timeStart) <= Date.parse(scope.timeEnd)
  );
}
export function normalizeScope(value: unknown): Scope {
  if (!scopeReady(value))
    throw new Error("Incomplete scope or unexpected scope fields");
  if (
    [value.project, value.environment, value.version].some(
      (identity) => redact(identity) !== identity,
    )
  )
    throw new Error(
      "Sensitive values are not allowed in scope identity fields",
    );
  return {
    project: value.project,
    environment: value.environment,
    version: value.version,
    timeStart: value.timeStart,
    timeEnd: value.timeEnd,
    revision: value.revision,
  };
}
