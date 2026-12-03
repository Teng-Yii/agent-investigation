import { expect, test } from "vitest";
import { redact } from "../../packages/investigation/src/materials/redaction.js";

test("JSON masking preserves nonsensitive integer lexemes, whitespace and line count", () => {
  const input =
    '{\n  "incident_id": 12345678901234567890,\n  "ratio": 1.2300e+2,\n  "password": "hidden-value",\n  "status": "open"\n}';
  const output = redact(input);
  expect(output).toBe(input.replace('"hidden-value"', '"[REDACTED]"'));
  expect(output.split("\n")).toHaveLength(input.split("\n").length);
});
test("escaped keys and nested JSON strings cannot hide a sensitive value", () => {
  const output = redact(
    '{"pass\\u0077ord":"secret-value","payload":"{\\"token\\":\\"nested-value\\",\\"id\\":12345678901234567890}"}',
  );
  expect(output).not.toContain("secret-value");
  expect(output).not.toContain("nested-value");
  expect(output).toContain("12345678901234567890");
  expect(() => JSON.parse(output)).not.toThrow();
});
test("multiline sensitive object is replaced without shifting later evidence lines", () => {
  const input =
    '{\n "credentials": {\n  "key": "hidden",\n  "extra": true\n },\n "id": 12345678901234567890\n}';
  const output = redact(input);
  expect(output).not.toContain("hidden");
  expect(output.split("\n")).toHaveLength(input.split("\n").length);
  expect(output.split("\n").findIndex((x) => x.includes('"id"'))).toBe(
    input.split("\n").findIndex((x) => x.includes('"id"')),
  );
  expect(() => JSON.parse(output)).not.toThrow();
});
test("repository snippets mask embedded private-key blocks and compound secret keys", () => {
  const key =
    "-----BEGIN OPENSSH PRIVATE KEY-----\nsynthetic-private-bytes\n-----END OPENSSH PRIVATE KEY-----";
  const code = "const fixtureKey = `" + key + "`;\nconst count = 2;";
  const safe = redact(code);
  expect(safe).not.toContain("synthetic-private-bytes");
  expect(safe.split("\n")).toHaveLength(code.split("\n").length);
  expect(
    redact(
      '{"aws_secret_access_key":"fixture-key-bytes","id":12345678901234567890}',
    ),
  ).not.toContain("fixture-key-bytes");
});
