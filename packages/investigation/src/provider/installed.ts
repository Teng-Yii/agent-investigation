import { createHash } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { Pool, PoolClient } from "pg";
import { BudgetLedger } from "../budget/ledger.js";
import { remainingCalls } from "../budget/call-capacity.js";
import type { ManagedCatalog, ManagedRoute } from "./catalog.js";
import { managedPricing } from "../budget/managed-pricing.js";
import { TeamError } from "../team/errors.js";

export const installationConfig = ".runtime/models.json";
export const installationAccount = (currency: string) =>
  "installed-model-budget:" + currency;
export interface RouteBinding {
  id: string;
  label: string;
  model: string;
  currency: string;
  target: string;
}
function bind(route: ManagedRoute): RouteBinding {
  const target = createHash("sha256")
    .update(
      JSON.stringify([
        route.vendor,
        route.protocol,
        route.baseUrl,
        route.model,
        route.currency,
        route.credentialEnv,
      ]),
    )
    .digest("hex");
  return {
    id: route.id,
    label: route.label,
    model: route.model,
    currency: route.currency,
    target,
  };
}

/** The installation owns the budget and routes. Client submissions only name a route. */
export class InstalledModels {
  constructor(
    readonly catalog: ManagedCatalog | null,
    private env: NodeJS.ProcessEnv,
    private configProblem?: string,
    private configLabel = installationConfig,
  ) {}
  private problem(r: ManagedRoute) {
    if (!this.env[r.credentialEnv]?.trim())
      return "安装者尚未配置此路线的模型凭据。";
    if (r.protocol === "claude-code") {
      const command = process.platform === "win32" ? "claude.exe" : "claude";
      const executable = (this.env.PATH ?? "")
        .split(delimiter)
        .filter(Boolean)
        .some((dir) => {
          try {
            const path = join(dir, command);
            accessSync(path, constants.X_OK);
            return statSync(path).isFile();
          } catch {
            return false;
          }
        });
      if (!executable)
        return "服务环境找不到 Claude Code，请安装者检查 claude 和 PATH。";
    }
  }
  publicView(admin: boolean) {
    const routes = (this.catalog?.routes ?? []).map((r) => {
      const reason = this.problem(r),
        available = !reason;
      return {
        id: r.id,
        label: r.label,
        model: r.model,
        provider: r.vendor,
        protocol: r.protocol,
        currency: r.currency,
        available,
        ...(reason ? { reason } : {}),
      };
    });
    const reason = !routes.length
      ? this.configProblem || "请联系安装者配置模型与预算，已有报告仍可查阅。"
      : undefined;
    return {
      modelCatalog: {
        routes,
        defaultId: this.catalog?.defaultRoute ?? null,
        reason,
      },
      ...(admin
        ? {
            installation: {
              configPath: this.configLabel,
              budgets: Object.entries(this.catalog?.budgets ?? {}).map(
                ([currency, b]) => ({ currency, ...b }),
              ),
              routes: (this.catalog?.routes ?? []).map((r) => ({
                id: r.id,
                credentialEnv: r.credentialEnv,
                credentialReady: Boolean(this.env[r.credentialEnv]?.trim()),
                priceVersion: r.priceVersion,
                priceSource: r.priceSource,
                baseUrl: r.baseUrl,
              })),
            },
          }
        : {}),
    };
  }
  async workspaceView(admin: boolean, db?: Pool) {
    const view = this.publicView(admin);
    const unavailable = new Map<string, string>();
    if (db && this.catalog) {
      const ledger = new BudgetLedger(db);
      for (const currency of Object.keys(this.catalog.budgets)) {
        const parent = installationAccount(currency);
        const [balance, calls] = await Promise.all([
          ledger.balance({ investigationId: parent }),
          remainingCalls(db, parent),
        ]);
        if (balance.unknown.units > 0n)
          unavailable.set(currency, "存在待核对费用，请联系安装者。");
        else if (!calls || balance.available.units <= 0n)
          unavailable.set(currency, "共享预算已用尽或已暂停，请联系安装者。");
      }
    }
    await Promise.all(
      view.modelCatalog.routes
        .filter((r) => r.available)
        .map(async (r) => {
          const reason = unavailable.get(r.currency);
          if (reason) {
            r.available = false;
            r.reason = reason;
            return;
          }
          try {
            await managedPricing(this.require(r.id).route);
          } catch {
            r.available = false;
            r.reason = "模型价格当前无法核验，请联系安装者。";
          }
        }),
    );
    if (admin && db && view.installation?.routes.length) {
      const recent = await db.query<{
        target: string;
        seen: Date;
      }>(`SELECT w.model_binding->>'target' target,max(a.dispatched_at) seen
        FROM workbench_settings w JOIN budget_attempts a ON a.account_id=w.investigation_id
        WHERE w.model_binding IS NOT NULL AND a.status='settled' AND a.usage IS NOT NULL
        GROUP BY w.model_binding->>'target'`);
      const seen = new Map(
        recent.rows.map((r) => [r.target, r.seen.toISOString()]),
      );
      view.installation.routes = view.installation.routes.map((r) => ({
        ...r,
        lastVerifiedAt: seen.get(
          bind(this.catalog!.routes.find((route) => route.id === r.id)!).target,
        ),
      }));
    }
    return view;
  }
  require(id: unknown) {
    const route = this.catalog?.routes.find((r) => r.id === id);
    if (!route)
      throw new TeamError("UNAVAILABLE", "此调查模型未配置，请联系安装者。");
    const budget = this.catalog?.budgets[route.currency];
    const problem = this.problem(route);
    if (problem) throw new TeamError("UNAVAILABLE", problem);
    if (!budget)
      throw new TeamError(
        "UNAVAILABLE",
        "缺少模型凭据或原币预算，请联系安装者。",
      );
    return { route, budget };
  }
  pin(id: unknown = this.catalog?.defaultRoute) {
    return bind(this.require(id).route);
  }
  restore(binding: RouteBinding | null | undefined) {
    if (!binding)
      throw new TeamError(
        "INVALID_STATE",
        "原调查未绑定当前安装的模型路线，请新建调查。",
      );
    const result = this.require(binding.id);
    if (bind(result.route).target !== binding.target)
      throw new TeamError(
        "CONFLICT",
        "原模型路线已变更，需恢复原配置或新建调查。",
      );
    return result;
  }
}

export async function syncInstallationBudgets(
  db: PoolClient,
  catalog: ManagedCatalog,
) {
  await db.query("BEGIN");
  try {
    for (const [currency, b] of Object.entries(catalog.budgets)) {
      const saved = await db.query(
        `INSERT INTO budget_accounts(id,currency,unit_scale,limit_units,max_calls) VALUES($1,$2,6,$3,$4)
         ON CONFLICT(id) DO UPDATE SET limit_units=excluded.limit_units,max_calls=excluded.max_calls
         WHERE budget_accounts.parent_id IS NULL AND budget_accounts.currency=excluded.currency AND budget_accounts.unit_scale=6
         RETURNING id`,
        [installationAccount(currency), currency, b.totalUnits, b.maxCalls],
      );
      if (!saved.rowCount) throw Error("安装预算账户与现有币种不匹配");
    }
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}
