import { json } from "../http.js";
import type { Route } from "../context.js";
import type { EvaluationApi } from "../../evaluation/api.js";

const RUN_ID = /^\/api\/evaluation\/runs\/([a-f0-9-]{36})$/;
const RUN_REVIEW = /^\/api\/evaluation\/runs\/([a-f0-9-]{36})\/review$/;

/** Offline evaluation catalog, experiments, runs and human review. */
export const evaluationRoutes: Route = async (deps, r) => {
  const { evaluation, runtime } = deps;
  if (r.path === "/api/evaluation/catalog" && r.method === "GET") {
    json(r.res, await evaluation.catalog());
    return true;
  }
  if (r.path === "/api/evaluation/runs" && r.method === "GET") {
    json(
      r.res,
      await evaluation.results(r.url.searchParams.get("experimentId") ?? ""),
    );
    return true;
  }
  if (r.path === "/api/evaluation/runs" && r.method === "POST") {
    json(
      r.res,
      await evaluation.startEvaluationCase(
        await r.json<Parameters<EvaluationApi["startEvaluationCase"]>[0]>(),
      ),
    );
    return true;
  }
  if (r.path === "/api/evaluation/experiments" && r.method === "POST") {
    const data = await r.json();
    json(
      r.res,
      await evaluation.createExperiment(
        data.id,
        { currency: "CNY", units: BigInt(data.total) },
        BigInt(data.perRun),
        data.configHash,
        runtime.mode === "real" ? "real" : "test",
      ),
    );
    return true;
  }
  const review = RUN_REVIEW.exec(r.path);
  if (review && r.method === "POST") {
    await evaluation.review(
      review[1],
      await r.json<Parameters<EvaluationApi["review"]>[1]>(),
    );
    json(r.res, { ok: true });
    return true;
  }
  const run = RUN_ID.exec(r.path);
  if (run && r.method === "GET") {
    json(r.res, await evaluation.getEvaluationResult(run[1]));
    return true;
  }
  return false;
};
