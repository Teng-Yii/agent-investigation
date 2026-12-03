import type { Pool } from "pg";
import { PersonalWorkspace, type PersonalDraft } from "./workspace.js";
import { PersonalResources, type BasisRef } from "./resources.js";
import { GlobalMemory } from "./global-memory.js";
import { PersonalMemory } from "./memory.js";
import { createPersonalProject } from "./projects.js";
import { incident } from "../team/incidents.js";
import { TeamError, uuid } from "../team/errors.js";
import type { TeamInvestigations } from "../team/investigations.js";

export class PersonalRoutes {
  private workspace: PersonalWorkspace;
  private resources: PersonalResources;
  private memory: PersonalMemory;
  private globalMemory: GlobalMemory;
  constructor(
    private pool: Pool,
    private investigations: TeamInvestigations,
    private mode: "manual" | "demo" | "real",
    cancel: (id: string) => Promise<void>,
  ) {
    this.workspace = new PersonalWorkspace(pool, mode);
    this.resources = new PersonalResources(pool);
    this.memory = new PersonalMemory(pool, cancel);
    this.globalMemory = new GlobalMemory(pool, cancel);
  }
  async handle(
    actor: string,
    path: string,
    method: string,
    data: Record<string, unknown>,
    query: URLSearchParams,
  ) {
    const write = method === "POST";
    const str = (name: string): string => {
      const v = data[name];
      if (typeof v !== "string")
        throw new TeamError("INVALID_INPUT", `${name} 必须为文本`);
      return v;
    };
    const scope = () => ({
      project: write ? str("projectId") : (query.get("projectId") ?? ""),
      environment: write
        ? str("environment")
        : (query.get("environment") ?? ""),
    });
    if (path === "workspace" && write) {
      const workspace = await this.workspace.ensure(actor);
      if (!this.investigations.installation) return workspace;
      const admin =
        (
          await this.pool.query(
            "SELECT is_admin FROM team_users WHERE id=$1 AND NOT disabled",
            [actor],
          )
        ).rows[0]?.is_admin === true;
      return {
        ...workspace,
        ...(await this.investigations.installation.workspaceView(
          admin,
          this.pool,
        )),
      };
    }
    if (path === "projects" && write)
      return createPersonalProject(this.pool, actor, data);
    if (path === "drafts" && write)
      return {
        id: await this.workspace.draft(actor, data as unknown as PersonalDraft),
      };
    if (path === "history" && !write)
      return this.workspace.history(actor, query.get("projectId") ?? "");
    if (path === "basis") {
      const { project, environment } = scope();
      return write
        ? this.resources.save(
            actor,
            project,
            environment,
            data as unknown as Parameters<PersonalResources["save"]>[3],
          )
        : this.resources.list(actor, project, environment);
    }
    if (path === "global-memory")
      return write
        ? this.globalMemory.save(actor, data)
        : this.globalMemory.list(actor);
    if (path === "memory" && !write) {
      const { project, environment } = scope();
      return this.memory.list(actor, project, environment);
    }
    if (path === "memory/prepare" && write)
      return this.memory.prepare(actor, str("investigationId"));
    if (path === "memory/confirm" && write)
      return this.memory.confirm(
        actor,
        str("investigationId"),
        data.view,
        data.verifiedOutcome,
      );
    if (path === "memory/retract" && write) {
      const { project, environment } = scope();
      return this.memory.retract(
        actor,
        project,
        environment,
        str("id"),
        data.revision as number,
        data.reason,
      );
    }
    if (path === "investigations" && write) {
      const incidentId = str("incidentId");
      await incident(this.pool, actor, incidentId, true);
      uuid(str("requestKey"));
      const managed = !!this.investigations.installation;
      if (!managed && !this.investigations.enabled)
        throw new TeamError("UNAVAILABLE", "模型调查当前不可用");
      const units = managed ? "0" : str("budgetUnits");
      const periodId = managed ? "" : str("period");
      if (!/^\d{1,15}$/.test(units) || !str("question").trim())
        throw new TeamError("INVALID_INPUT", "调查问题或额度不合法");
      const period = managed
        ? null
        : (
            await this.pool.query(
              "SELECT synthetic,created_by FROM team_budget_periods WHERE period=$1",
              [periodId],
            )
          ).rows[0];
      if (
        this.mode === "demo" &&
        (!period?.synthetic || period.created_by !== actor)
      )
        throw new TeamError("FORBIDDEN", "个人模拟调查只能使用本人的模拟周期");
      if (
        !Array.isArray(data.materialIds) ||
        !Array.isArray(data.sourceIds) ||
        !Array.isArray(data.basis) ||
        typeof data.memoryEnabled !== "boolean" ||
        typeof data.cooperationEnabled !== "boolean"
      )
        throw new TeamError("INVALID_INPUT", "请选择材料、依据和调查选项");
      if (
        data.sourceIds.length &&
        (!Array.isArray(data.sourceBindings) ||
          data.sourceBindings.length !== data.sourceIds.length)
      )
        throw new TeamError(
          "INVALID_INPUT",
          "请刷新并确认所选数据源的配置版本",
        );
      const basisMaterials = await this.resources.attach(
        actor,
        incidentId,
        data.basis as BasisRef[],
      );
      const materialIds = [
        ...new Set([...(data.materialIds as string[]), ...basisMaterials]),
      ];
      const run = await this.investigations.submit(actor, incidentId, {
        requestKey: str("requestKey"),
        question: str("question"),
        materialIds,
        sourceIds: data.sourceIds as string[],
        sourceBindings: data.sourceBindings as
          | { id: string; revision: number }[]
          | undefined,
        budgetUnits: units,
        period: periodId,
        ...(managed && data.routeId !== undefined
          ? { routeId: str("routeId") }
          : {}),
        strategy: "dynamic-single",
        contextMode: "native",
        memoryEnabled: data.memoryEnabled,
        cooperationEnabled: data.cooperationEnabled,
        personalEntry: true,
      });
      return { id: run };
    }
    if (path === "tasks" && !write) {
      const incidentId = query.get("incidentId") ?? "",
        run = uuid(query.get("investigationId") ?? "");
      await incident(this.pool, actor, incidentId);
      if (
        !(
          await this.pool.query(
            "SELECT 1 FROM incident_investigations WHERE incident_id=$1 AND investigation_id=$2",
            [incidentId, run],
          )
        ).rowCount
      )
        throw new TeamError("NOT_FOUND", "调查不属于此记录");
      return (
        await this.pool.query(
          `SELECT t.id,t.role,t.status,t.scope_revision,t.attempt_id,
        (SELECT a.payload->'report' FROM task_artifacts a WHERE a.task_id=t.id AND a.valid AND a.scope_revision=t.scope_revision LIMIT 1) AS report
        FROM tasks t WHERE t.investigation_id=$1 ORDER BY t.scope_revision,t.role,t.id`,
          [run],
        )
      ).rows;
    }
    throw new TeamError("NOT_FOUND", "个人调查接口不存在");
  }
}
