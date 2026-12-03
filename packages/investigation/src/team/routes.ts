import { SourceService } from "../sources/service.js";
import type { Pool } from "pg";
import { TeamAuth } from "./auth.js";
import { TeamDirectory, type Role } from "./access.js";
import { IncidentService, type IncidentState } from "./incidents.js";
import { TeamMaterials } from "./materials.js";
import { TeamKnowledge } from "./knowledge.js";
import { TeamBudget } from "./budget.js";
import { TeamInvestigations, type TeamRunner } from "./investigations.js";
import { TeamError } from "./errors.js";
import { PersonalRoutes } from "../personal/routes.js";
export class TeamRoutes {
  readonly investigations: TeamInvestigations;
  readonly sources: SourceService;
  private auth: TeamAuth;
  private directory: TeamDirectory;
  private incidents: IncidentService;
  private materials: TeamMaterials;
  private knowledge: TeamKnowledge;
  private budget: TeamBudget;
  private personal: PersonalRoutes;
  constructor(
    pool: Pool,
    runner?: TeamRunner,
    mode: "manual" | "demo" | "real" = "manual",
  ) {
    this.sources = new SourceService(pool);
    this.auth = new TeamAuth(pool);
    this.directory = new TeamDirectory(pool);
    this.incidents = new IncidentService(pool);
    this.materials = new TeamMaterials(pool);
    this.knowledge = new TeamKnowledge(pool);
    this.budget = new TeamBudget(pool);
    this.investigations = new TeamInvestigations(pool, runner);
    this.personal = new PersonalRoutes(
      pool,
      this.investigations,
      mode,
      async (id) => {
        await runner?.cancel(id);
      },
    );
  }
  // The HTTP parser guarantees an object; services validate individual command fields.
  async handle(
    actor: string,
    path: string,
    method: string,
    data: Record<string, unknown>,
    query: URLSearchParams,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (path.startsWith("personal/"))
      return this.personal.handle(
        actor,
        path.slice("personal/".length),
        method,
        data,
        query,
      );
    const str = (name: string, optional = false): string => {
      const value = data[name];
      if (optional && (value === undefined || value === "")) return "";
      if (typeof value !== "string")
        throw new TeamError("INVALID_INPUT", `${name} 必须为文本`);
      return value;
    };
    const integer = (name: string): number => {
      const value = data[name];
      if (typeof value !== "number" || !Number.isSafeInteger(value))
        throw new TeamError("INVALID_INPUT", `${name} 必须为整数`);
      return value;
    };
    const write = method === "POST";
    const [resource, id, action, key, sub] = path.split("/");
    if (resource === "password" && write)
      return this.auth.changePassword(actor, str("current"), str("password"));
    if (resource === "users" && !id)
      return write
        ? {
            id: await this.auth.createUser(
              actor,
              str("username"),
              str("displayName"),
              str("password"),
            ),
          }
        : this.auth.users(actor);
    if (resource === "users" && id && action === "disabled" && write)
      return this.auth.disable(actor, id, data.disabled as boolean);
    if (resource === "budget" && !id)
      return write
        ? {
            id: await this.budget.createPeriod(
              actor,
              str("period"),
              str("limitUnits"),
              integer("maxCalls"),
            ),
          }
        : this.budget.get(actor);
    if (resource === "projects") {
      if (!id)
        return write
          ? { id: await this.directory.createProject(actor, str("name")) }
          : this.directory.list(actor);
      if (action === "sources") {
        if (key && sub === "check" && write)
          return this.sources.check(actor, id, key, str("requestKey"), signal);
        if (!key)
          return write
            ? this.sources.save(actor, id, {
                id: str("id", true) || undefined,
                revision: data.revision as number | undefined,
                name: str("name"),
                environment: str("environment"),
                enabled: data.enabled as boolean,
                config: data.config,
              })
            : this.sources.list(
                actor,
                id,
                query.get("environment") ?? undefined,
              );
      }
      if (action === "members")
        return write
          ? this.directory.setMember(
              actor,
              id,
              str("userId"),
              str("role") as Role,
            )
          : this.directory.members(actor, id);
      if (action === "incidents")
        return write
          ? {
              id: await this.incidents.create(actor, id, {
                title: str("title"),
                impact: str("impact"),
                service: str("service"),
                environment: str("environment"),
                version: str("version"),
                severity: str("severity"),
                ownerId: str("ownerId"),
                occurredAt: str("occurredAt"),
              }),
            }
          : this.incidents.list(actor, id);
      if (action === "knowledge" && !write)
        return this.knowledge.search(actor, id, query.get("q") ?? "");
    }
    if (resource === "incidents" && id) {
      if (!action && !write) return this.incidents.get(actor, id);
      if (action === "scope" && write)
        return this.incidents.revise(actor, id, integer("revision"), {
          title: str("title"),
          impact: str("impact"),
          service: str("service"),
          environment: str("environment"),
          version: str("version"),
          occurredAt: str("occurredAt"),
          ownerId: str("ownerId"),
          severity: str("severity"),
          reason: str("reason"),
        });
      if (action === "status" && write)
        return this.incidents.transition(
          actor,
          id,
          integer("revision"),
          str("status") as IncidentState,
          str("note"),
        );
      if (action === "owner" && write)
        return this.incidents.assign(
          actor,
          id,
          integer("revision"),
          str("ownerId"),
        );
      if (action === "actions" && !key && write)
        return {
          id: await this.incidents.addAction(actor, id, {
            title: str("title"),
            kind: str("kind"),
            ownerId: str("ownerId"),
            dueAt: str("dueAt", true),
          }),
        };
      if (action === "actions" && key && write)
        return this.incidents.completeAction(
          actor,
          id,
          key,
          str("result"),
          str("evidence"),
        );
      if (action === "retrospectives" && write)
        return {
          id: await this.incidents.saveRetrospective(
            actor,
            id,
            integer("revision"),
            {
              summary: str("summary"),
              causeStatus: str("causeStatus"),
              cause: str("cause"),
              lessons: str("lessons"),
              investigationId: str("investigationId", true),
            },
          ),
        };
      if (action === "collections") {
        if (key && sub === "cancel" && write)
          return this.sources.cancel(actor, id, key);
        if (!key)
          return write
            ? this.sources.collect(
                actor,
                id,
                {
                  sourceId: str("sourceId"),
                  requestKey: str("requestKey"),
                  request: data.request,
                },
                signal,
              )
            : this.sources.collections(actor, id);
      }
      if (action === "materials")
        return write
          ? this.materials.upload(actor, id, {
              name: str("name"),
              content: str("content"),
              kind: str("kind") as "log" | "code" | "document",
              source: str("source"),
              timeEnd: str("timeEnd"),
            })
          : this.materials.read(actor, id, key);
      if (action === "knowledge" && write)
        return key
          ? this.knowledge.retract(
              actor,
              id,
              key,
              integer("revision"),
              str("reason"),
            )
          : {
              id: await this.knowledge.confirm(
                actor,
                id,
                str("retrospectiveId"),
                str("outcome"),
              ),
            };
      if (action === "investigations") {
        if (!key && write) {
          const run = await this.investigations.create(actor, id, {
            requestKey: str("requestKey"),
            question: str("question"),
            materialIds: data.materialIds as string[],
            sourceIds: data.sourceIds as string[] | undefined,
            budgetUnits: str("budgetUnits"),
            strategy: str("strategy", true) || "dynamic-single",
            contextMode: str("contextMode"),
            period: str("period"),
          });
          await this.investigations.start(actor, id, run);
          return { id: run };
        }
        if (key && !write && !sub)
          return this.investigations.get(actor, id, key);
        if (key && write && sub === "continue")
          return this.investigations.resume(actor, id, key, {
            requestKey: str("requestKey"),
            revision: integer("revision"),
            text: str("text", true),
            materialIds: data.materialIds as string[],
            timeBudgetMs: integer("timeBudgetMs"),
          });
        if (key && write && sub === "cancel")
          return this.investigations.cancel(actor, id, key);
      }
    }
    throw new TeamError("NOT_FOUND", "接口不存在");
  }
}
