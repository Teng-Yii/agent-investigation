// A rejected draft has no trusted claim bindings. Rebuild them from selected,
// versioned snapshots in the already-authorized repair turn.
import { createHash } from "node:crypto";
import type {
  InvestigationInput,
  Material,
  Report,
} from "../investigation/types.js";
import { compatibleMaterial } from "./validate.js";
import { REPORT_SCHEMA, reportStructureErrors } from "./contract.js";
import { reviewDirections, reviewRelationErrors } from "./relations.js";

export type NumberedSource = Pick<Material, "id" | "revision" | "hash"> & {
  lines: Record<string, string>;
};
export const draftHash = (raw: string) =>
  createHash("sha256").update(raw).digest("hex");

export async function numberedSources(
  input: InvestigationInput,
  get: (id: string) => Promise<Material>,
): Promise<NumberedSource[] | undefined> {
  if (!input.materials.length || input.materials.length > 20) return;
  const sources: NumberedSource[] = [];
  let bytes = 0;
  for (const { id, ref } of input.materials) {
    const m = await get(id);
    if (
      m.id !== id ||
      ref.materialId !== id ||
      m.deleted ||
      m.revision !== ref.revision ||
      m.hash !== ref.hash ||
      !compatibleMaterial(m, input.scope)
    )
      throw Error("Format review material binding changed");
    bytes += Buffer.byteLength(m.content);
    if (bytes > 32000 || m.content.length > 20_000) return;
    const lines = m.content.split("\n");
    if (lines.length > 200) return;
    sources.push({
      id,
      revision: m.revision,
      hash: m.hash,
      lines: Object.fromEntries(lines.map((s, i) => [i + 1, s])),
    });
  }
  return sources;
}

// Recovery reads this packet from recorded events. Verify the numbered rows still
// describe the same snapshot before checking a terminal response against them.
export function intactFormatSources(value: unknown): value is NumberedSource[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 20 &&
    value.every((s) => {
      if (
        !s ||
        typeof s.id !== "string" ||
        !Number.isSafeInteger(s.revision) ||
        s.revision < 1 ||
        !s.lines ||
        typeof s.lines !== "object" ||
        Array.isArray(s.lines)
      )
        return false;
      const rows = Object.entries(s.lines);
      return (
        rows.length > 0 &&
        rows.length <= 200 &&
        rows.every(
          ([key, line], i) =>
            key === String(i + 1) &&
            typeof line === "string" &&
            !line.includes("\n"),
        ) &&
        draftHash(Object.values(s.lines).join("\n")) === s.hash
      );
    })
  );
}

const tokens = (text: string) =>
  text.match(/[A-Za-z0-9_]+(?:[.-][A-Za-z0-9_]+)*/g) ?? [];
// Match only verbatim JSON fields, record IDs, and integer values of named fields.
const integerField = /^\s*"([A-Za-z_][\w.-]*)"\s*:\s*(\d+)\s*,?\s*$/;
export function formatCoverageErrors(
  report: Report,
  sources: NumberedSource[],
): string[] {
  const anchors = new Set<string>();
  const measurements = new Map<string, Set<string>>();
  const collectionTimes = new Set<string>();
  for (const source of sources) {
    const header = source.lines["2"] ?? "";
    if (
      source.lines["1"] === "采集证据快照" &&
      header.startsWith("来源与查询：")
    ) {
      try {
        const meta = JSON.parse(header.slice("来源与查询：".length));
        if (
          typeof meta?.collectedAt === "string" &&
          /^\d{4}-\d{2}-\d{2}T/.test(meta.collectedAt)
        )
          collectionTimes.add(meta.collectedAt);
        if (typeof meta?.scopeBinding === "string") anchors.add("scopeBinding");
      } catch {
        /* An unrecognized header supplies no metadata anchors. */
      }
    }
    for (const line of Object.values(source.lines)) {
      const field = /^\s*"([A-Za-z_][\w.-]*)"\s*:\s*(.*)$/.exec(line);
      if (!field) continue;
      anchors.add(field[1]);
      const metric = integerField.exec(line);
      if (metric) {
        const names = measurements.get(metric[2]) ?? new Set<string>();
        names.add(metric[1]);
        measurements.set(metric[2], names);
      }
      const id = /^"([\w.-]+)"\s*,?\s*$/.exec(field[2])?.[1];
      if (id && /[a-z]/i.test(id) && /[0-9-]/.test(id)) anchors.add(id);
    }
  }
  const errors: string[] = [];
  for (const section of ["facts", "hypotheses"] as const)
    report[section].forEach((claim, i) => {
      const mentioned = new Set(tokens(claim.text));
      const needed = [...mentioned].filter((t) => anchors.has(t));
      const missingValues = new Set(
        [...mentioned].filter((t) =>
          [...(measurements.get(t) ?? [])].some((name) => mentioned.has(name)),
        ),
      );
      const missingTimes = new Set(
        [...collectionTimes].filter((t) => claim.text.includes(t)),
      );
      if (!needed.length && !missingValues.size && !missingTimes.size) return;
      const cited = new Set<string>();
      for (const ref of claim.evidence) {
        const source = sources.find(
          (s) =>
            s.id === ref.materialId &&
            s.hash === ref.hash &&
            s.revision === ref.revision,
        );
        if (!source) continue;
        for (const [n, line] of Object.entries(source.lines))
          if (Number(n) >= ref.startLine && Number(n) <= ref.endLine) {
            for (const t of tokens(line)) cited.add(t);
            for (const t of missingTimes)
              if (line.includes(t)) missingTimes.delete(t);
            const metric = integerField.exec(line);
            if (metric && mentioned.has(metric[1]))
              missingValues.delete(metric[2]);
          }
      }
      if (
        missingTimes.size ||
        missingValues.size ||
        needed.some((t) => !cited.has(t))
      )
        errors.push(
          `/${section}/${i}/evidence: 本条引用缺少正文提到的记录标识、字段或指标值所在行；比较时分别引用两方的标识与计量行`,
        );
    });
  return errors;
}

// Check quotations against their own material and range. A unique match elsewhere
// is a repair hint only; never change a reference on behalf of the model.
function numberedQuoteErrors(
  report: Report,
  sources: NumberedSource[],
): string[] {
  const errors: string[] = [];
  for (const [i, review] of (report.hypothesisReviews ?? []).entries())
    for (const direction of reviewDirections) {
      for (const [j, q] of (review[direction] ?? []).entries()) {
        const path = `/hypothesisReviews/${i}/${direction}/${j}`;
        const ref = q.ref;
        const source = sources.find(
          (s) =>
            s.id === ref.materialId &&
            s.hash === ref.hash &&
            s.revision === ref.revision,
        );
        if (!source) {
          errors.push(path + "/ref: 引用未绑定本核引包中的材料版本");
          continue;
        }
        const lines = Object.values(source.lines);
        if (
          ref.endLine <= lines.length &&
          ref.endLine >= ref.startLine &&
          lines
            .slice(ref.startLine - 1, ref.endLine)
            .join("\n")
            .includes(q.quote)
        )
          continue;
        const full = lines.join("\n"),
          at = full.indexOf(q.quote);
        let hint = "";
        if (at >= 0 && at === full.lastIndexOf(q.quote)) {
          const first = full.slice(0, at).split("\n").length;
          const last = first + q.quote.split("\n").length - 1;
          hint = `；同一材料中逐字匹配位于第 ${first}–${last} 行，请核对它是否支持本条判断`;
        }
        errors.push(path + "/quote: 引文未完整落在所引行段" + hint);
      }
    }
  return errors;
}

export function numberedEvidenceErrors(
  report: Report,
  sources: NumberedSource[],
): string[] {
  return [
    ...formatCoverageErrors(report, sources),
    ...numberedQuoteErrors(report, sources),
    ...reviewRelationErrors(report, true),
  ];
}

// For feedback only: one malformed sibling must not hide independent evidence
// errors. Keep original paths and never use these projections as a report.
export function draftEvidenceDiagnostics(
  raw: unknown,
  sources: NumberedSource[],
): string[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const errors: string[] = [];
  for (const section of ["facts", "hypotheses", "hypothesisReviews"] as const) {
    const items = (raw as Record<string, unknown>)[section];
    if (!Array.isArray(items)) continue;
    for (const [i, item] of items
      .slice(0, REPORT_SCHEMA.properties[section].maxItems)
      .entries()) {
      const single = {
        facts: [],
        hypotheses: [],
        conflicts: [],
        missing: [],
        nextChecks: [],
        [section]: [item],
      };
      if (reportStructureErrors(single).length) continue;
      for (const msg of numberedEvidenceErrors(single as Report, sources))
        errors.push(msg.replace(`/${section}/0/`, `/${section}/${i}/`));
    }
  }
  return errors;
}
