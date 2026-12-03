import { redactJsonText } from "./json-redaction.js";
/** Secret-bearing field names, including prefixed forms such as access_token or clientSecret. */
const secretNames =
  "password|passwd|secret|token|api[_-]?key|private[_-]?key|access[_-]?key|credentials?";
export const sensitiveKey = (key: string) =>
  /^(?:[a-z0-9]*)(?:password|passwd|secret|token|apikey|privatekey|accesskey|credentials?|authorization)$/i.test(
    key.normalize("NFKC").replace(/[_.-]/g, ""),
  );
const sensitiveAssignment = new RegExp(
  `((?:${secretNames})["']?\\s*[:=]\\s*)(?:\\\\"(?:[^\\\\]|\\\\(?!")|\\\\\\\\)*?(?:\\\\"|$)|"(?:\\\\.|[^"\\\\])*(?:"|$)|'(?:\\\\.|[^'\\\\])*(?:'|$)|[^\\s"',;]+)`,
  "gi",
);

/** JSON payloads are sanitized before encoding, so escaping cannot hide values. */
export function redactValue(value: unknown): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        sensitiveKey(key) ? "[REDACTED]" : redactValue(item),
      ]),
    );
  return value;
}

export function redact(text: string, depth = 0): string {
  if (depth > 16) throw Error("Nested JSON exceeds redaction limit");
  const json = redactJsonText(text, sensitiveKey, (value) =>
    redact(value, depth + 1),
  );
  if (json !== undefined) return json;
  return redactPlainText(text);
}

export function redactPlainText(text: string): string {
  return text
    .replace(
      /-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g,
      (match) =>
        "[REDACTED PRIVATE KEY]" +
        "\n".repeat((match.match(/\n/g) ?? []).length),
    )
    .replace(sensitiveAssignment, (match, prefix: string) =>
      /^(?:\\?["'])?\[REDACTED\](?:\\?["'])?$/.test(match.slice(prefix.length))
        ? match
        : prefix + "[REDACTED]",
    )
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi, "$1 [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "[REDACTED]")
    .replace(
      /(\b[a-z][a-z0-9+.-]{0,31}:\/\/[^\s:/]+:)[^\s@]+@/gi,
      "$1[REDACTED]@",
    );
}
