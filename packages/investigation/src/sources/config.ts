import { isAbsolute } from "node:path";
import {
  SourceError,
  WEB_READ_REQUEST,
  type CollectionRequest,
  type SourceConfig,
  type SshConnection,
  type RepositoryConfig,
  type WebConfig,
} from "./types.js";
import {
  validateRepositoryConfig,
  validateRepositoryRequest,
} from "./repository-policy.js";
import { parseWebUrl, resolveWebUrl } from "./web-policy.js";

export const SOURCE_SECRET = /^INVESTIGATION_SOURCE_SECRET_[A-Z0-9_]{1,80}$/;
export function sourceEnvironment(
  env: Record<string, string | undefined> = process.env,
) {
  const selected = Object.fromEntries(
    Object.entries(env).filter(
      ([key, value]) => SOURCE_SECRET.test(key) && value !== undefined,
    ),
  );
  const socket = env.SSH_AUTH_SOCK;
  return {
    ...selected,
    ...(socket &&
    isAbsolute(socket) &&
    ![...socket].some((c) => c.charCodeAt(0) < 32)
      ? { SSH_AUTH_SOCK: socket }
      : {}),
  };
}
const invalid = (): never => {
  throw new SourceError("INVALID_INPUT", "数据源配置或采集参数不合法");
};
function object(value: unknown, keys: string[]): Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => !keys.includes(k))
  )
    invalid();
  return value as Record<string, unknown>;
}
function text(value: unknown, max = 200): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > max ||
    [...value].some((c) => c.charCodeAt(0) < 32)
  )
    invalid();
  return value as string;
}
function strings(value: unknown, max: number, allowEmpty = false): string[] {
  if (
    !Array.isArray(value) ||
    value.length > max ||
    (!allowEmpty && !value.length)
  )
    invalid();
  const items = (value as unknown[]).map((v) => text(v));
  if (new Set(items).size !== items.length) invalid();
  return items;
}
const identifier = (value: unknown) => {
  const s = text(value, 63);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(s)) invalid();
  return s;
};
const binding = (value: unknown) => {
  const s = text(value);
  if (!SOURCE_SECRET.test(s)) invalid();
  return s;
};
function ssh(value: unknown): SshConnection {
  const c = object(value, ["alias", "configFile"]),
    alias = text(c.alias, 120);
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(alias)) invalid();
  const configFile =
    c.configFile === undefined ? undefined : text(c.configFile, 1024);
  if (configFile && !isAbsolute(configFile)) invalid();
  return { alias, ...(configFile ? { configFile } : {}) };
}
function path(value: unknown): string {
  const s = text(value, 1024);
  if (!s.startsWith("/") || s.split("/").includes("..")) invalid();
  return s;
}
export function parseSourceConfig(value: unknown): SourceConfig {
  if (Buffer.byteLength(JSON.stringify(value) ?? "") > 16000) invalid();
  const kind = (value as { kind?: unknown } | undefined)?.kind;
  if (kind === "repository") {
    const c = object(value, [
      "kind",
      "location",
      "ref",
      "authorizationBinding",
    ]);
    const config: RepositoryConfig = {
      kind,
      location: text(c.location, 2048),
      ...(c.ref === undefined ? {} : { ref: text(c.ref, 200) }),
      ...(c.authorizationBinding === undefined
        ? {}
        : { authorizationBinding: binding(c.authorizationBinding) }),
    };
    validateRepositoryConfig(config);
    return config;
  }
  if (kind === "web") {
    const c = object(value, ["kind", "url", "bearerBinding"]);
    const config: WebConfig = {
      kind,
      url: parseWebUrl(text(c.url, 2048)).href,
      ...(c.bearerBinding === undefined
        ? {}
        : { bearerBinding: binding(c.bearerBinding) }),
    };
    return config;
  }
  if (kind === "ssh-logs") {
    const c = object(value, [
      "kind",
      "ssh",
      "currentPath",
      "archivePatterns",
      "timezone",
    ]);
    const currentPath = path(c.currentPath);
    if (/[*?[\]]/.test(currentPath)) invalid();
    const archivePatterns = strings(c.archivePatterns, 12, true).map(path),
      timezone = text(c.timezone, 100);
    try {
      new Intl.DateTimeFormat("en", { timeZone: timezone }).format();
    } catch {
      invalid();
    }
    return { kind, ssh: ssh(c.ssh), currentPath, archivePatterns, timezone };
  }
  if (kind === "ssh-postgres") {
    const c = object(value, [
      "kind",
      "ssh",
      "remoteHost",
      "remotePort",
      "database",
      "username",
      "passwordBinding",
      "tables",
    ]);
    const remoteHost = text(c.remoteHost, 250);
    if (
      !/^[A-Za-z0-9][A-Za-z0-9.:-]*$/.test(remoteHost) ||
      !Number.isSafeInteger(c.remotePort) ||
      Number(c.remotePort) < 1 ||
      Number(c.remotePort) > 65535
    )
      invalid();
    if (!Array.isArray(c.tables) || !c.tables.length || c.tables.length > 12)
      invalid();
    const tables = (c.tables as unknown[]).map((v) => {
      const t = object(v, ["schema", "name", "columns", "filterColumns"]);
      const columns = strings(t.columns, 32).map(identifier),
        filterColumns = strings(t.filterColumns, 16, true).map(identifier);
      if (filterColumns.some((k) => !columns.includes(k))) invalid();
      return {
        schema: identifier(t.schema),
        name: identifier(t.name),
        columns,
        filterColumns,
      };
    });
    if (
      new Set(tables.map((t) => `${t.schema}.${t.name}`)).size !== tables.length
    )
      invalid();
    return {
      kind,
      ssh: ssh(c.ssh),
      remoteHost,
      remotePort: Number(c.remotePort),
      database: text(c.database, 80),
      username: text(c.username, 80),
      passwordBinding: binding(c.passwordBinding),
      tables,
    };
  }
  if (kind === "mcp") {
    const c = object(value, ["kind", "url", "bearerBinding", "allowedTools"]);
    const raw = text(c.url, 2048);
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return invalid();
    }
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !(
        url.protocol === "https:" ||
        (url.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
      )
    )
      invalid();
    const allowedTools = strings(c.allowedTools, 20);
    if (allowedTools.some((t) => !/^[A-Za-z0-9_.:/-]{1,120}$/.test(t)))
      invalid();
    return {
      kind,
      url: raw,
      allowedTools,
      ...(c.bearerBinding === undefined
        ? {}
        : { bearerBinding: binding(c.bearerBinding) }),
    };
  }
  return invalid();
}
export function parseCollectionRequest(
  configValue: unknown,
  value: unknown,
): CollectionRequest {
  const config = parseSourceConfig(configValue);
  if (Buffer.byteLength(JSON.stringify(value) ?? "") > 8192) invalid();
  if (config.kind === "repository") {
    const r = object(value, [
      "kind",
      "action",
      "path",
      "query",
      "offset",
      "startLine",
      "endLine",
    ]);
    if (r.kind !== "repository") invalid();
    const request = r as unknown as Extract<
      CollectionRequest,
      { kind: "repository" }
    >;
    validateRepositoryRequest(request);
    return { ...request };
  }
  if (config.kind === "web") {
    const r = object(value, ["kind", "action", "path"]);
    if (
      r.kind !== "web" ||
      (r.action !== undefined && r.action !== WEB_READ_REQUEST.action) ||
      (r.path !== undefined && typeof r.path !== "string")
    )
      invalid();
    resolveWebUrl(config.url, r.path as string | undefined);
    // Both spellings identify the same snapshot request for idempotency and provenance.
    return {
      kind: "web",
      ...(r.path === undefined ? {} : { path: r.path as string }),
    };
  }
  if (config.kind === "ssh-logs") {
    const r = object(value, [
      "kind",
      "query",
      "timeStart",
      "timeEnd",
      "includeArchives",
    ]);
    if (
      r.kind !== "logs" ||
      typeof r.query !== "string" ||
      r.query.length > 200 ||
      typeof r.includeArchives !== "boolean"
    )
      invalid();
    const timeStart = text(r.timeStart, 40),
      timeEnd = text(r.timeEnd, 40);
    if (
      ![timeStart, timeEnd].every(
        (t) => /(Z|[+-]\d{2}:\d{2})$/.test(t) && Number.isFinite(Date.parse(t)),
      ) ||
      Date.parse(timeEnd) < Date.parse(timeStart) ||
      Date.parse(timeEnd) - Date.parse(timeStart) > 7 * 86400000
    )
      invalid();
    return {
      kind: "logs",
      query: r.query as string,
      timeStart,
      timeEnd,
      includeArchives: r.includeArchives as boolean,
    };
  }
  if (config.kind === "ssh-postgres") {
    const r = object(value, ["kind", "table", "filters", "limit"]),
      table = config.tables.find((t) => `${t.schema}.${t.name}` === r.table);
    if (
      r.kind !== "database" ||
      !table ||
      !Array.isArray(r.filters) ||
      r.filters.length > 12 ||
      !Number.isSafeInteger(r.limit) ||
      Number(r.limit) < 1 ||
      Number(r.limit) > 200
    )
      invalid();
    const filters = (r.filters as unknown[]).map((v) => {
      const f = object(v, ["column", "op", "value"]);
      if (
        !table!.filterColumns.includes(String(f.column)) ||
        !["eq", "gte", "lte"].includes(String(f.op)) ||
        !(
          f.value === null ||
          ["string", "number", "boolean"].includes(typeof f.value)
        ) ||
        (typeof f.value === "string" && f.value.length > 500) ||
        (typeof f.value === "number" && !Number.isFinite(f.value))
      )
        invalid();
      return f as unknown as Extract<
        CollectionRequest,
        { kind: "database" }
      >["filters"][number];
    });
    return {
      kind: "database",
      table: r.table as string,
      filters,
      limit: Number(r.limit),
    };
  }
  const r = object(value, ["kind", "tool", "arguments"]);
  if (
    r.kind !== "mcp" ||
    !config.allowedTools.includes(String(r.tool)) ||
    !r.arguments ||
    typeof r.arguments !== "object" ||
    Array.isArray(r.arguments)
  )
    invalid();
  return {
    kind: "mcp",
    tool: r.tool as string,
    arguments: r.arguments as Record<string, unknown>,
  };
}
