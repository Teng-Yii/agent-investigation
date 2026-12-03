import { spawn } from "node:child_process";
import { Duplex } from "node:stream";
import { isIP } from "node:net";
import { Client } from "pg";
import { deadline, sshArguments, sshEnvironment } from "./ssh.js";
import {
  SourceError,
  type SourceAdapter,
  type SshPostgresConfig,
  type CollectionContext,
  type CollectionRequest,
  type DatabaseTable,
  type CollectedEvidence,
} from "./types.js";

const identifier = (value: string) =>
  /^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(value);
const quote = (value: string) => `"${value}"`;
function validate(
  config: SshPostgresConfig,
  request?: CollectionRequest,
): DatabaseTable | undefined {
  if (
    (!isIP(config.remoteHost) &&
      !/^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/.test(config.remoteHost)) ||
    !Number.isInteger(config.remotePort) ||
    config.remotePort < 1 ||
    config.remotePort > 65535 ||
    !config.database ||
    !config.username ||
    !config.passwordBinding ||
    config.tables.length < 1 ||
    config.tables.length > 32 ||
    config.tables.some(
      (table) =>
        !identifier(table.schema) ||
        !identifier(table.name) ||
        table.columns.length < 1 ||
        table.columns.length > 64 ||
        table.columns.some((column) => !identifier(column)) ||
        table.filterColumns.some((column) => !table.columns.includes(column)),
    )
  ) {
    throw new SourceError(
      "INVALID_INPUT",
      "Invalid database source configuration",
    );
  }
  if (!request) return;
  if (
    request.kind !== "database" ||
    !Number.isInteger(request.limit) ||
    request.limit < 1 ||
    request.limit > 10000 ||
    request.filters.length > 32
  )
    throw new SourceError("INVALID_INPUT", "Invalid structured database query");
  const table = config.tables.find(
    (candidate) => `${candidate.schema}.${candidate.name}` === request.table,
  );
  if (
    !table ||
    request.filters.some(
      (filter) => !table.filterColumns.includes(filter.column),
    )
  )
    throw new SourceError(
      "FORBIDDEN",
      "Database query exceeds the configured allowlist",
    );
  if (
    request.filters.some(
      (filter) =>
        !["eq", "gte", "lte"].includes(filter.op) ||
        !(
          filter.value === null ||
          typeof filter.value === "boolean" ||
          (typeof filter.value === "number" && Number.isFinite(filter.value)) ||
          (typeof filter.value === "string" && filter.value.length <= 4096)
        ) ||
        (filter.value === null && filter.op !== "eq"),
    )
  )
    throw new SourceError(
      "INVALID_INPUT",
      "Invalid structured database filter",
    );
  return table;
}

async function verifyReadOnly(client: Client, tables: DatabaseTable[]) {
  const roles = await client.query(
    `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE pg_catalog.pg_has_role(current_user, oid, 'MEMBER') AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) AS privileged`,
  );
  if (roles.rows[0]?.privileged !== false)
    throw new SourceError(
      "FORBIDDEN",
      "Database account must be nonprivileged and read-only",
    );
  for (const table of tables) {
    const relation = `${quote(table.schema)}.${quote(table.name)}`;
    const access = await client.query(
      `SELECT c.relkind, pg_catalog.has_table_privilege(c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR pg_catalog.has_any_column_privilege(c.oid,'INSERT,UPDATE,REFERENCES') AS writable FROM pg_catalog.pg_class c WHERE c.oid=pg_catalog.to_regclass($1)`,
      [relation],
    );
    if (
      access.rows.length !== 1 ||
      !["r", "p"].includes(access.rows[0].relkind) ||
      access.rows[0].writable !== false
    )
      throw new SourceError(
        "FORBIDDEN",
        "Configured tables require a nonwriting database account",
      );
    const columns = await client.query(
      `SELECT bool_and(pg_catalog.has_column_privilege($1, col, 'SELECT')) AS readable FROM unnest($2::text[]) col`,
      [relation, table.columns],
    );
    if (columns.rows[0]?.readable !== true)
      throw new SourceError(
        "FORBIDDEN",
        "Database account cannot read the configured columns",
      );
  }
}

async function withDatabase<T>(
  config: SshPostgresConfig,
  context: CollectionContext,
  action: (client: Client) => Promise<T>,
): Promise<T> {
  const timer = deadline(context);
  let close: (() => Promise<void>) | undefined;
  try {
    timer.signal.throwIfAborted();
    const destination = `${isIP(config.remoteHost) === 6 ? `[${config.remoteHost}]` : config.remoteHost}:${config.remotePort}`;
    // -W is an SSH direct TCP channel on stdin/stdout: no listening port, race,
    // local proxy server, or arbitrary command is exposed.
    const child = spawn(
      "ssh",
      [
        ...sshArguments(config.ssh, context),
        "-W",
        destination,
        "--",
        config.ssh.alias,
      ],
      { stdio: ["pipe", "pipe", "pipe"], env: sshEnvironment() },
    );
    const processClosed = new Promise<void>((resolve) =>
      child.once("close", () => resolve()),
    );
    child.stderr.resume();
    const stream = Object.assign(
      Duplex.from({ readable: child.stdout, writable: child.stdin }),
      {
        connect() {
          queueMicrotask(() => stream.emit("connect"));
          return stream;
        },
        setNoDelay() {
          return stream;
        },
        setKeepAlive() {
          return stream;
        },
      },
    );
    stream.on("error", () => {});
    child.once("error", () =>
      stream.destroy(
        new SourceError("UNAVAILABLE", "SSH database source is unavailable"),
      ),
    );
    child.once("exit", () => stream.destroy());
    const client = new Client({
      stream: () => stream,
      host: config.remoteHost,
      port: config.remotePort,
      database: config.database,
      user: config.username,
      password: () => context.resolveSecret(config.passwordBinding),
      ssl: false,
      connectionTimeoutMillis: context.limits.timeoutMs,
      query_timeout: context.limits.timeoutMs,
      application_name: "investigation-source",
      options: "-c default_transaction_read_only=on -c search_path=pg_catalog",
    });
    client.on("error", () => {});
    const abort = () => {
      stream.destroy(timer.signal.reason);
      child.kill("SIGKILL");
    };
    timer.signal.addEventListener("abort", abort, { once: true });
    close = async () => {
      timer.signal.removeEventListener("abort", abort);
      stream.destroy();
      child.kill("SIGKILL");
      await Promise.all([client.end().catch(() => {}), processClosed]);
    };
    if (timer.signal.aborted) abort();
    await client.connect();
    timer.signal.throwIfAborted();
    await client.query("BEGIN READ ONLY");
    await client.query(
      "SELECT set_config('statement_timeout',$1,true), set_config('lock_timeout',$1,true), set_config('idle_in_transaction_session_timeout',$1,true)",
      [`${context.limits.timeoutMs}ms`],
    );
    await verifyReadOnly(client, config.tables);
    const result = await action(client);
    await client.query("ROLLBACK");
    timer.signal.throwIfAborted();
    return result;
  } catch (error) {
    if (timer.signal.aborted) throw timer.signal.reason;
    if (error instanceof SourceError) throw error;
    throw new SourceError(
      "UNAVAILABLE",
      "SSH database source is unavailable or the query could not complete",
    );
  } finally {
    await close?.();
    timer.dispose();
  }
}

export const sshPostgresAdapter: SourceAdapter<SshPostgresConfig> = {
  async check(config, context) {
    validate(config);
    return withDatabase(config, context, async () => ({
      ready: true,
      capabilities: ["database"],
    }));
  },
  async collect(config, request, context): Promise<CollectedEvidence> {
    const table = validate(config, request)!;
    if (request.kind !== "database")
      throw new SourceError(
        "INVALID_INPUT",
        "Expected structured database query",
      );
    return withDatabase(config, context, async (client) => {
      const values: (string | number | boolean | null)[] = [];
      const where = request.filters.map((filter) => {
        if (filter.value === null) return `${quote(filter.column)} IS NULL`;
        values.push(filter.value);
        return `${quote(filter.column)} ${{ eq: "=", gte: ">=", lte: "<=" }[filter.op]} $${values.length}`;
      });
      const rowLimit = Math.min(request.limit, context.limits.maxRows);
      values.push(rowLimit + 1);
      const rowParameter = values.length;
      values.push(
        Math.min(context.limits.maxBytes, context.limits.maxScanBytes) + 1,
      );
      const query = `SELECT left(row_to_json(evidence)::text,$${values.length}) AS value FROM (SELECT ${table.columns.map(quote).join(",")} FROM ${quote(table.schema)}.${quote(table.name)}${where.length ? ` WHERE ${where.join(" AND ")}` : ""} LIMIT $${rowParameter}) evidence`;
      await client.query(
        `DECLARE source_rows NO SCROLL CURSOR FOR ${query}`,
        values,
      );
      let text = "";
      let rows = 0;
      let bytes = 0;
      let scanBytes = 0;
      let truncated = false;
      for (let index = 0; index <= rowLimit; index++) {
        const page = await client.query<{ value: string }>(
          "FETCH FORWARD 1 FROM source_rows",
        );
        if (!page.rows.length) break;
        const line = `${page.rows[0].value}\n`;
        const size = Buffer.byteLength(line);
        scanBytes += size;
        if (
          rows >= rowLimit ||
          scanBytes > context.limits.maxScanBytes ||
          bytes + size > context.limits.maxBytes
        ) {
          truncated = true;
          break;
        }
        text += line;
        rows++;
        bytes += size;
      }
      await client.query("CLOSE source_rows");
      return {
        text,
        truncated,
        metadata: {
          rows,
          bytes,
          scanBytes,
          scanScope: "returned-payload",
          readOnly: true,
          partialCoverage: truncated,
          table: request.table,
          columns: table.columns,
        },
      };
    });
  },
};
