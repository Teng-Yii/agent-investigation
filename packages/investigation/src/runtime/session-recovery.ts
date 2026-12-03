import { numberedEvidenceErrors } from "../report/format-review.js";
import {
  CITATION_REVIEW_POLICY,
  savedCitationReview,
  unreviewedCitationReport,
} from "../report/citation-review.js";
import {
  COMPACT_REVIEW_CONTRACT,
  LEGACY_COMPACT_REVIEW_CONTRACT,
  isCompactReviewContract,
  readReviewSources,
  decodeCompactReview,
} from "../report/compact-review.js";
import {
  REVIEW_RELATION_CONTRACT,
  reviewRelationErrors,
} from "../report/relations.js";
import { parseReportJson } from "../report/json.js";
import type { Context } from "@deepseek-ai/cordis";
import "@deepseek-ai/dsh-session-persistence";
import { SessionId, type SessionEvent } from "@deepseek-ai/dsh-session";
import { SessionPersistenceNotFoundError } from "@deepseek-ai/dsh-session-persistence";
import type {
  Report,
  ReviewTarget,
  ReviewSource,
} from "../investigation/types.js";
import {
  reportStructureErrors,
  WORKER_CONTRACT,
  isWorkerRole,
} from "../report/contract.js";
export interface SessionMetadata {
  workerContract?: typeof WORKER_CONTRACT;
  citationReviewEligible?: boolean;
  reviewContract?:
    | typeof REVIEW_RELATION_CONTRACT
    | typeof COMPACT_REVIEW_CONTRACT
    | typeof LEGACY_COMPACT_REVIEW_CONTRACT;
  reviewSources?: ReviewSource[];
  omittedReviewSources?: number;
  role?: string;
  requiresReview: boolean;
  reviewTargets?: ReviewTarget[];
}
export type SessionOutcome = (
  | { state: "missing" }
  | { state: "incomplete" }
  | { state: "completed"; report: Report }
) & { metadata?: SessionMetadata; citationDraft?: Report };
/** Candidates still require current source/presentation validation and settled fees. */
export async function validatedSessionReport(
  saved: SessionOutcome,
  validate: (report: Report) => Promise<boolean>,
): Promise<Report | undefined> {
  if (saved.state !== "completed") return;
  for (const report of [
    saved.report,
    ...(saved.citationDraft ? [saved.citationDraft] : []),
  ]) {
    if (
      saved.metadata?.workerContract &&
      reportStructureErrors(report, "worker").length
    )
      continue;
    if (await validate(report)) return report;
  }
}
/** Read the latest turn only. Callers still own JSON, contract, source and budget validation. */
export function readSessionTerminal(
  events: readonly SessionEvent[],
):
  | { state: "completed"; text: string }
  | { state: "incomplete"; reason: string } {
  const endIndex = events.findLastIndex((e) => e.type === "turn/end");
  const startIndex = events.findLastIndex((e) => e.type === "turn/start");
  const end = events[endIndex];
  if (!end || end.type !== "turn/end" || startIndex > endIndex)
    return { state: "incomplete", reason: "open-turn" };
  if (end.data.reason.kind !== "completed")
    return { state: "incomplete", reason: end.data.reason.kind };
  const previousEnd = events.findLastIndex(
    (e, index) => index < endIndex && e.type === "turn/end",
  );
  const messageIndex = events.findLastIndex(
    (e) => e.type === "assistant/message",
  );
  const message = events[messageIndex];
  if (
    !message ||
    message.type !== "assistant/message" ||
    messageIndex < startIndex ||
    messageIndex <= previousEnd ||
    messageIndex > endIndex
  )
    return { state: "incomplete", reason: "missing-message" };
  return {
    state: "completed",
    text: message.data.message.content
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join(""),
  };
}
/** Opens a read handle only; never resumes an Agent or starts model work. */
export async function inspectSession(
  ctx: Context,
  id: string,
): Promise<SessionOutcome> {
  let handle;
  try {
    handle = await ctx.sessionPersistence.open(SessionId(id), "read");
  } catch (error) {
    if (error instanceof SessionPersistenceNotFoundError)
      return { state: "missing" };
    throw error;
  }
  try {
    const { events } = await handle.read();
    // Only the original runtime request establishes the recovery contract.
    // Repair prompts, generated reports and injected context cannot replace it.
    const initial = events.find(
      (e) => e.type === "user/message" && e.data.source.kind === "user",
    );
    let metadata: SessionMetadata | undefined;
    let invalidInitial = false;
    if (initial?.type === "user/message") {
      const prompt = initial.data.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("");
      const marker = "\nINVESTIGATION_INPUT=";
      const offset = prompt.indexOf(marker);
      if (offset >= 0) {
        try {
          const input = JSON.parse(prompt.slice(offset + marker.length));
          if (input && typeof input === "object" && !Array.isArray(input)) {
            metadata = {
              ...(typeof input.role === "string" ? { role: input.role } : {}),
              requiresReview: Object.hasOwn(input, "reviewTargets"),
            };
            if (Object.hasOwn(input, "citationReviewPolicy")) {
              if (
                input.citationReviewPolicy !== CITATION_REVIEW_POLICY ||
                !Array.isArray(input.materials)
              )
                invalidInitial = true;
              else
                metadata.citationReviewEligible =
                  (input.materials.length > 1 ||
                    (Array.isArray(input.sourceIds) &&
                      input.sourceIds.length > 0)) &&
                  !input.reviewTargets &&
                  !input.reviewSources;
            }
            if (Object.hasOwn(input, "workerContract")) {
              if (
                input.workerContract !== WORKER_CONTRACT ||
                !isWorkerRole(input.role) ||
                metadata.requiresReview
              )
                invalidInitial = true;
              else metadata.workerContract = WORKER_CONTRACT;
            }
            if (Object.hasOwn(input, "reviewContract")) {
              if (
                (input.reviewContract !== REVIEW_RELATION_CONTRACT &&
                  !isCompactReviewContract(input.reviewContract)) ||
                !metadata.requiresReview
              )
                invalidInitial = true;
              else {
                metadata.reviewContract = input.reviewContract;
                if (isCompactReviewContract(input.reviewContract)) {
                  metadata.reviewSources = readReviewSources(
                    input.reviewSources,
                  );
                  const omitted = input.omittedReviewSources ?? 0;
                  if (!Number.isSafeInteger(omitted) || omitted < 0)
                    invalidInitial = true;
                  else metadata.omittedReviewSources = omitted;
                }
              }
            }
            const targets = input.reviewTargets;
            if (
              Array.isArray(targets) &&
              targets.length <= 12 &&
              targets.every(
                (t) =>
                  t &&
                  typeof t.id === "string" &&
                  t.id.length > 0 &&
                  ["code", "log"].includes(t.role),
              ) &&
              !reportStructureErrors({
                facts: targets,
                hypotheses: [],
                conflicts: [],
                missing: [],
                nextChecks: [],
              }).length
            )
              metadata.reviewTargets = targets;
          } else invalidInitial = true;
        } catch {
          invalidInitial = true;
        }
      }
    }
    if (invalidInitial)
      return { state: "incomplete", metadata: { requiresReview: true } };
    const review = metadata?.citationReviewEligible
      ? savedCitationReview(events)
      : undefined;
    const citationDraft = review?.fallbackDraft
      ? unreviewedCitationReport(review.fallbackDraft, "恢复时未确认自检完成")
      : undefined;
    const recovered = {
      ...(metadata ? { metadata } : {}),
      ...(citationDraft ? { citationDraft } : {}),
    };
    const fallback = () =>
      citationDraft
        ? { state: "completed" as const, report: citationDraft, ...recovered }
        : { state: "incomplete" as const, ...recovered };
    const terminal = readSessionTerminal(events);
    if (
      review &&
      (terminal.state !== "completed" ||
        events.findLastIndex((e) => e.type === "assistant/message") <
          review.requestIndex)
    )
      return fallback();
    if (terminal.state !== "completed")
      return { state: "incomplete", ...recovered };
    const text = terminal.text;
    try {
      const parsed = parseReportJson(text);
      if (
        metadata?.workerContract &&
        reportStructureErrors(parsed, "worker").length
      )
        return fallback();
      if (
        metadata?.citationReviewEligible &&
        reportStructureErrors(parsed, "aggregate").length
      )
        return fallback();
      if (
        review?.formatSources &&
        numberedEvidenceErrors(parsed as Report, review.formatSources).length
      )
        return fallback();
      if (
        review &&
        !review.fallbackDraft &&
        !review.formatSources &&
        reviewRelationErrors(parsed as Report, true).length
      )
        return fallback();
      if (
        metadata?.citationReviewEligible &&
        !review &&
        (parsed as Report).hypotheses.length
      )
        return {
          state: "completed",
          report: unreviewedCitationReport(
            parsed as Report,
            "恢复时未确认自检完成",
          ),
          ...recovered,
        };
      return {
        state: "completed",
        report: isCompactReviewContract(metadata?.reviewContract)
          ? decodeCompactReview(
              parsed,
              metadata!.reviewTargets ?? [],
              metadata!.reviewSources ?? [],
              metadata!.omittedReviewSources,
              metadata!.reviewContract,
            )
          : (parsed as Report),
        ...recovered,
      };
    } catch {
      return fallback();
    }
  } finally {
    await handle.close();
  }
}
