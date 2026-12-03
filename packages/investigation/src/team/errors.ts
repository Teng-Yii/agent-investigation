export class TeamError extends Error {
  constructor(
    public readonly code:
      | "INVALID_INPUT"
      | "INVALID_STATE"
      | "FORBIDDEN"
      | "NOT_FOUND"
      | "CONFLICT"
      | "UNAUTHENTICATED"
      | "UNAVAILABLE"
      | "RATE_LIMITED",
    message: string,
  ) {
    super(message);
  }
}
export function text(value: unknown, name: string, max = 4000): string {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new TeamError(
      "INVALID_INPUT",
      `${name}不能为空且不能超过 ${max} 字符`,
    );
  return value.trim();
}
export function uuid(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value,
    )
  )
    throw new TeamError("INVALID_INPUT", "标识不合法");
  return value;
}
export function date(value: unknown): string {
  const s = text(value, "时间", 80);
  if (!/(Z|[+-]\d{2}:\d{2})$/.test(s) || !Number.isFinite(Date.parse(s)))
    throw new TeamError("INVALID_INPUT", "时间不合法");
  return new Date(s).toISOString();
}
