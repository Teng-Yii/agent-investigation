import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { json, body } from "../http.js";
import { WorkbenchError } from "../errors.js";
import type { Route } from "../context.js";
import { SKILL_MAX_TOTAL_BYTES } from "../../skills/import.js";

const RECENT_INVESTIGATIONS = 50;
const EVENT_PAGE_SIZE = 100;
const EXAMPLE_FILES = ["app.log", "change.diff"] as const;

/** Workbench-wide state, refresh events, example materials and Skills. */
export const systemRoutes: Route = async (deps, r) => {
  const { pool, memory, skills } = deps;
  if (r.path === "/api/state" && r.method === "GET") {
    const [investigations, experience, versions] = await Promise.all([
      pool.query(
        "SELECT id,question,status,scope FROM investigations ORDER BY created_at DESC LIMIT $1",
        [RECENT_INVESTIGATIONS],
      ),
      memory.list(),
      skills.list(),
    ]);
    json(r.res, {
      investigations: investigations.rows,
      memory: experience,
      skills: versions,
    });
    return true;
  }
  if (r.path === "/api/events" && r.method === "GET") {
    const after = r.url.searchParams.get("after") ?? "0";
    if (!/^\d{1,16}$/.test(after))
      throw new WorkbenchError(400, "Invalid cursor");
    const { rows } = await pool.query(
      'SELECT seq AS "eventId",investigation_id,kind FROM workbench_events WHERE seq>$1 ORDER BY seq LIMIT $2',
      [after, EVENT_PAGE_SIZE],
    );
    json(r.res, rows);
    return true;
  }
  if (r.path === "/api/example" && r.method === "GET") {
    json(r.res, {
      files: await Promise.all(
        EXAMPLE_FILES.map(async (name) => ({
          name,
          content: await readFile(
            resolve(deps.root, "tests/fixtures/timeout-v42", name),
            "utf8",
          ),
          kind: name.endsWith(".diff") ? "code" : "log",
        })),
      ),
    });
    return true;
  }
  if (r.path === "/api/skills" && r.method === "POST") {
    const result = await skills.importSkill(
      await body(r.req, SKILL_MAX_TOTAL_BYTES),
    );
    await deps.event(null, "skill-imported");
    json(r.res, result);
    return true;
  }
  if (r.path === "/api/skills/enable" && r.method === "POST") {
    const data = await r.json();
    await skills.enableSkill(data.id, data.hash);
    await deps.event(null, "skill-enabled");
    json(r.res, { ok: true });
    return true;
  }
  return false;
};
