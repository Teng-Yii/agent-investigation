import { redactPlainText, sensitiveKey } from "../materials/redaction.js";
import { redactJsonText } from "../materials/json-redaction.js";

function sourceSensitiveKey(key: string, secrets: readonly string[]): boolean {
  // Renaming a field could silently merge two observations under the same key.
  if (secrets.some((secret) => key.includes(secret)))
    throw Error("Credential in source field name");
  return sensitiveKey(key) || /^(?:email|phone|mobile|id_?card)$/i.test(key);
}

function maskBindings(text: string, secrets: readonly string[]): string {
  for (const secret of secrets) text = text.replaceAll(secret, "[REDACTED]");
  return text;
}

// Apply the same policy before repository slicing and before snapshot publication.
export function redactSourceText(
  text: string,
  secrets: readonly string[] = [],
  depth = 0,
): string {
  if (depth > 16) throw Error("Nested JSON exceeds redaction limit");
  const json = redactJsonText(
    text,
    (key) => sourceSensitiveKey(key, secrets),
    (value) => redactSourceText(value, secrets, depth + 1),
    (value) => maskBindings(value, secrets),
  );
  if (json !== undefined) return json;
  return maskBindings(redactPlainText(text), secrets).replace(
    /((?:email|phone|mobile|id_?card)["']?\s*[:=]\s*)[^\s,;]+/gi,
    "$1[REDACTED]",
  );
}

export function redactSourceValue(
  value: unknown,
  secrets: readonly string[],
): unknown {
  if (typeof value === "string") return redactSourceText(value, secrets);
  if (Array.isArray(value))
    return value.map((item) => redactSourceValue(item, secrets));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        sourceSensitiveKey(key, secrets)
          ? "[REDACTED]"
          : redactSourceValue(item, secrets),
      ]),
    );
  if (
    typeof value === "number" &&
    maskBindings(String(value), secrets) !== String(value)
  )
    return "[REDACTED]";
  return value;
}
