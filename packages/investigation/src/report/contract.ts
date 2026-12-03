import { sourceKindsByDirection } from "./relations.js";
const text = { type: "string", maxLength: 4000 } as const;
const reference = {
  type: "object",
  required: ["materialId", "revision", "hash", "startLine", "endLine"],
  properties: {
    materialId: { type: "string" },
    hash: { type: "string" },
    revision: { type: "integer", minimum: 1 },
    startLine: { type: "integer", minimum: 1 },
    endLine: { type: "integer", minimum: 1 },
  },
} as const;
const claim = {
  type: "object",
  required: ["text", "evidence"],
  properties: {
    text: { ...text, minLength: 1, pattern: "\\S" },
    evidence: { type: "array", minItems: 1, maxItems: 20, items: reference },
  },
} as const;
const quoted = {
  type: "object",
  required: ["ref", "quote"],
  properties: {
    materialKind: { type: "string", enum: ["code", "log", "document"] },
    sourceKind: {
      type: "string",
      enum: ["observation", "hypothesis", "limitation", "context", "premise"],
    },
    reason: { type: "string", minLength: 1, maxLength: 1000, pattern: "\\S" },
    ref: reference,
    quote: { type: "string", minLength: 1, maxLength: 2000, pattern: "\\S" },
  },
} as const;
const review = {
  type: "object",
  required: ["targetId", "verdict", "support", "against", "nextCheck"],
  properties: {
    targetId: { type: "string", minLength: 1, maxLength: 100 },
    verdict: {
      type: "string",
      enum: ["supported", "contradicted", "unresolved"],
    },
    context: { type: "array", maxItems: 4, items: quoted },
    limitations: { type: "array", maxItems: 4, items: quoted },
    support: { type: "array", maxItems: 4, items: quoted },
    against: { type: "array", maxItems: 4, items: quoted },
    nextCheck: {
      type: "string",
      minLength: 1,
      maxLength: 1000,
      pattern: "\\S",
    },
  },
} as const;
export const REPORT_SCHEMA = {
  type: "object",
  required: ["facts", "hypotheses", "conflicts", "missing", "nextChecks"],
  properties: {
    hypothesisReviews: { type: "array", maxItems: 12, items: review },
    facts: { type: "array", maxItems: 50, items: claim },
    hypotheses: { type: "array", maxItems: 50, items: claim },
    conflicts: { type: "array", maxItems: 50, items: text },
    missing: { type: "array", maxItems: 50, items: text },
    nextChecks: { type: "array", maxItems: 50, items: text },
  },
} as const;
// New model output declares evidence roles; saved legacy reports remain readable.
const classifiedQuote = {
  ...quoted,
  required: [...quoted.required, "sourceKind", "reason"],
};
export const MODEL_REPORT_SCHEMA = {
  ...REPORT_SCHEMA,
  properties: {
    ...REPORT_SCHEMA.properties,
    hypothesisReviews: {
      ...REPORT_SCHEMA.properties.hypothesisReviews,
      items: {
        ...review,
        properties: {
          ...review.properties,
          ...Object.fromEntries(
            Object.entries(sourceKindsByDirection).map(([key, kinds]) => [
              key,
              {
                type: "array",
                maxItems: 4,
                items: {
                  ...classifiedQuote,
                  properties: {
                    ...classifiedQuote.properties,
                    sourceKind: { type: "string", enum: kinds },
                  },
                },
              },
            ]),
          ),
        },
      },
    },
  },
};

export const WORKER_CONTRACT = "worker-v1" as const;
export const isWorkerRole = (role: unknown): boolean =>
  role === "code" || role === "log";
export const WORKER_REPORT_SCHEMA = {
  ...REPORT_SCHEMA,
  additionalProperties: false,
  properties: {
    facts: REPORT_SCHEMA.properties.facts,
    hypotheses: REPORT_SCHEMA.properties.hypotheses,
    conflicts: REPORT_SCHEMA.properties.conflicts,
    missing: REPORT_SCHEMA.properties.missing,
    nextChecks: REPORT_SCHEMA.properties.nextChecks,
  },
};

// Validate the backward-compatible stored shape. New model classifications are
// checked separately by reviewRelationErrors; diagnostics never include generated values.
export function reportStructureErrors(
  value: unknown,
  mode: "model" | "aggregate" | "worker" = "model",
): string[] {
  const errors: string[] = [];
  function check(v: unknown, s: any, path: string): void {
    const fail = (message: string) => errors.push(`${path || "/"}: ${message}`);
    if (s.enum && !s.enum.includes(v)) fail("invalid enum value");
    if (s.type === "object") {
      if (!v || typeof v !== "object" || Array.isArray(v)) {
        fail("expected object");
        return;
      }
      const o = v as Record<string, unknown>;
      if (s.additionalProperties === false) {
        if (Object.hasOwn(o, "hypothesisReviews"))
          errors.push(
            "/hypothesisReviews: worker不生成自评；删除此字段，保留有效事实、假设及引用，由协调者评议",
          );
        if (
          Object.keys(o).some(
            (k) => !Object.hasOwn(s.properties, k) && k !== "hypothesisReviews",
          )
        )
          fail(
            "worker只允许facts、hypotheses、conflicts、missing、nextChecks，删除额外字段",
          );
      }
      for (const key of s.required || [])
        if (!(key in o)) errors.push(`${path}/${key}: required`);
      for (const [key, sub] of Object.entries(s.properties || {}))
        if (key in o) check(o[key], sub, `${path}/${key}`);
    } else if (s.type === "array") {
      if (!Array.isArray(v)) {
        fail("expected array");
        return;
      }
      if (v.length < (s.minItems ?? 0) || v.length > s.maxItems)
        fail("invalid array length");
      v.slice(0, s.maxItems).forEach((item, i) =>
        check(item, s.items, `${path}/${i}`),
      );
    } else if (s.type === "string") {
      if (typeof v !== "string") {
        fail("expected string");
        return;
      }
      if (
        v.length > (s.maxLength ?? Infinity) ||
        v.length < (s.minLength ?? 0) ||
        (s.pattern && !new RegExp(s.pattern).test(v))
      )
        fail("invalid string length or content");
    } else if (
      s.type === "integer" &&
      (!Number.isSafeInteger(v) || Number(v) < s.minimum)
    )
      fail("expected positive safe integer");
  }
  const schema =
    mode === "worker"
      ? WORKER_REPORT_SCHEMA
      : mode === "model"
        ? REPORT_SCHEMA
        : {
            ...REPORT_SCHEMA,
            properties: Object.fromEntries(
              Object.entries(REPORT_SCHEMA.properties).map(([key, field]) => [
                key,
                key === "hypothesisReviews"
                  ? field
                  : { ...field, maxItems: 200 },
              ]),
            ),
          };
  check(value, schema, "");
  return errors;
}
