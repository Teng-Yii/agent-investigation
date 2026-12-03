import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { parseEnv } from "node:util";
type Environment = Record<string, string | undefined>;
/** Runtime-only loader. Does not source shell code or import arbitrary settings. */
export async function loadProjectEnvironment(
  root: string,
  environment: Environment = process.env,
  allowed: string[] = ["DEEPSEEK_API_KEY"],
): Promise<void> {
  for (const name of [".env.local", ".env"]) {
    if (allowed.every((name) => environment[name] !== undefined)) return;
    let text: string;
    try {
      text = await readFile(resolve(root, name), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      // eslint-disable-next-line preserve-caught-error -- the cause may echo .env contents
      throw Error("Cannot load project environment configuration");
    }
    if (Buffer.byteLength(text) > 65536)
      throw Error("Environment configuration exceeds 64 KB");
    let parsed: Environment;
    try {
      parsed = parseEnv(text);
    } catch {
      throw Error("Invalid environment configuration syntax");
    }
    for (const key of allowed)
      if (environment[key] === undefined && Object.hasOwn(parsed, key))
        environment[key] = parsed[key];
  }
}
/** Use the real branch only once a qualified real provider is explicitly enabled. */
export function providerEnvironment(
  environment: Environment,
  mode: "demo" | "real",
): Environment {
  if (mode === "demo") return {};
  const key = environment.DEEPSEEK_API_KEY?.trim();
  if (!key) throw Error("DEEPSEEK_API_KEY is required for real model mode");
  if (/[\r\n\0]/.test(key) || key.length > 8192)
    throw Error("Invalid DEEPSEEK_API_KEY configuration");
  return { DEEPSEEK_API_KEY: key };
}
export function configurationStatus(environment: Environment = process.env) {
  return {
    deepseekApiKeyConfigured: Boolean(environment.DEEPSEEK_API_KEY?.trim()),
  };
}

/** DSH uses a separate HOME. Forward the database role and an explicit passfile path, never its contents. */
export function localPostgresEnvironment(env: NodeJS.ProcessEnv = process.env) {
  const pg: Record<string, string> = {};
  if (env.PGUSER) pg.PGUSER = env.PGUSER;
  if (env.PGPASSFILE) pg.PGPASSFILE = requiredAbsolutePath("PGPASSFILE", env);
  return pg;
}

/** Launcher-provided paths must be present and absolute; fail at startup, not mid-run. */
export function requiredAbsolutePath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const value = env[name];
  if (!value || !isAbsolute(value))
    throw Error(`${name} must be an absolute path`);
  return value;
}
