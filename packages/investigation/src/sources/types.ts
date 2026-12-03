/** Non-secret configuration. Credentials remain in administrator-supplied local bindings. */
export interface SshConnection {
  alias: string;
  configFile?: string;
}
export interface SshLogsConfig {
  kind: "ssh-logs";
  ssh: SshConnection;
  currentPath: string;
  archivePatterns: string[];
  timezone: string;
}
export interface DatabaseTable {
  schema: string;
  name: string;
  columns: string[];
  filterColumns: string[];
}
export interface SshPostgresConfig {
  kind: "ssh-postgres";
  ssh: SshConnection;
  remoteHost: string;
  remotePort: number;
  database: string;
  username: string;
  passwordBinding: string;
  tables: DatabaseTable[];
}
export interface McpConfig {
  kind: "mcp";
  url: string;
  bearerBinding?: string;
  /** Explicit administrator-reviewed read-only tool names; annotations alone grant no access. */
  allowedTools: string[];
}
export interface RepositoryConfig {
  kind: "repository";
  location: string;
  ref?: string;
  authorizationBinding?: string;
}
export interface WebConfig {
  kind: "web";
  url: string;
  bearerBinding?: string;
}
export type SourceConfig =
  | SshLogsConfig
  | SshPostgresConfig
  | McpConfig
  | RepositoryConfig
  | WebConfig;
export const WEB_READ_REQUEST = { kind: "web", action: "read" } as const;
export type CollectionRequest =
  | {
      kind: "logs";
      query: string;
      timeStart: string;
      timeEnd: string;
      includeArchives: boolean;
    }
  | {
      kind: "database";
      table: string;
      filters: {
        column: string;
        op: "eq" | "gte" | "lte";
        value: string | number | boolean | null;
      }[];
      limit: number;
    }
  | { kind: "mcp"; tool: string; arguments: Record<string, unknown> }
  | {
      kind: "repository";
      action: "list" | "search" | "read";
      path?: string;
      query?: string;
      offset?: number;
      startLine?: number;
      endLine?: number;
    }
  | { kind: "web"; action?: typeof WEB_READ_REQUEST.action; path?: string };
export interface CollectionLimits {
  timeoutMs: number;
  maxBytes: number;
  maxRows: number;
  maxFiles: number;
  maxScanBytes: number;
}
export interface CollectionContext {
  signal: AbortSignal;
  limits: CollectionLimits;
  resolveSecret(binding: string): string;
}
export interface CollectedEvidence {
  /** Adapter-owned classification, never accepted from a remote tool response. */
  materialKind?: "code" | "log" | "document";
  /** Text only. The service redacts this and persists it as immutable material. */
  text: string;
  truncated: boolean;
  metadata: Record<string, unknown>;
}
export interface ConnectionInfo {
  ready: boolean;
  capabilities: string[];
  details?: Record<string, unknown>;
  /** Safe tool names/schema metadata only; never credentials or raw backend errors. */
  tools?: {
    name: string;
    description?: string;
    inputSchema: Record<string, unknown>;
  }[];
}
export interface SourceAdapter<C extends SourceConfig = SourceConfig> {
  check(config: C, context: CollectionContext): Promise<ConnectionInfo>;
  collect(
    config: C,
    request: CollectionRequest,
    context: CollectionContext,
  ): Promise<CollectedEvidence>;
}
export class SourceError extends Error {
  constructor(
    readonly code:
      | "INVALID_INPUT"
      | "FORBIDDEN"
      | "UNAVAILABLE"
      | "CANCELLED"
      | "LIMIT",
    message: string,
    readonly hint?: "authentication" | "redirect" | "content",
  ) {
    super(message);
  }
}
