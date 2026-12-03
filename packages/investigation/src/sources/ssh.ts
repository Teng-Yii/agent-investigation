import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { isAbsolute } from "node:path";
import {
  SourceError,
  type CollectionContext,
  type SshConnection,
} from "./types.js";

/** SSH transport never inherits model or database credentials from the runtime. */
export function sshEnvironment(
  env: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const selected: Record<string, string> = {};
  for (const key of ["PATH", "HOME"]) {
    if (env[key] !== undefined) selected[key] = env[key];
  }
  const socket = env.SSH_AUTH_SOCK;
  if (
    socket &&
    isAbsolute(socket) &&
    ![...socket].some(
      (character) =>
        character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    )
  ) {
    selected.SSH_AUTH_SOCK = socket;
  }
  return selected;
}

export function sshArguments(
  config: SshConnection,
  context: CollectionContext,
): string[] {
  if (
    !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(config.alias) ||
    (config.configFile !== undefined &&
      (!isAbsolute(config.configFile) ||
        [...config.configFile].some(
          (character) => character.charCodeAt(0) < 32,
        )))
  ) {
    throw new SourceError("INVALID_INPUT", "Invalid SSH connection binding");
  }
  return [
    ...(config.configFile ? ["-F", config.configFile] : []),
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "ForwardAgent=no",
    "-o",
    "PermitLocalCommand=no",
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    `ConnectTimeout=${Math.max(1, Math.ceil(context.limits.timeoutMs / 1000))}`,
    "-o",
    "LogLevel=ERROR",
  ];
}

export function deadline(context: CollectionContext) {
  for (const value of Object.values(context.limits)) {
    if (!Number.isSafeInteger(value) || value <= 0)
      throw new SourceError("INVALID_INPUT", "Invalid collection limits");
  }
  if (
    context.limits.timeoutMs > 120000 ||
    context.limits.maxBytes > 10485760 ||
    context.limits.maxScanBytes > 1073741824 ||
    context.limits.maxFiles > 1000 ||
    context.limits.maxRows > 10000
  ) {
    throw new SourceError(
      "INVALID_INPUT",
      "Collection limits exceed adapter bounds",
    );
  }
  const controller = new AbortController();
  const abort = () =>
    controller.abort(
      new SourceError("CANCELLED", "Source collection cancelled"),
    );
  context.signal.addEventListener("abort", abort, { once: true });
  if (context.signal.aborted) abort();
  const timer = setTimeout(
    () =>
      controller.abort(new SourceError("LIMIT", "Source collection timed out")),
    context.limits.timeoutMs,
  );
  timer.unref();
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      context.signal.removeEventListener("abort", abort);
    },
  };
}

/** The command is adapter-owned code. Request values are transmitted only on stdin. */
export async function runSshPython(
  config: SshConnection,
  helper: string,
  payload: unknown,
  context: CollectionContext,
): Promise<string> {
  const timer = deadline(context);
  try {
    timer.signal.throwIfAborted();
    // Keep the SSH input channel open. EOF then means transport cancellation;
    // a remote watcher exits even if the helper is blocked in file I/O.
    const wrapper = `import sys,io,os,threading,base64
source_input=sys.stdin
sys.stdin=io.StringIO(source_input.readline())
def disconnected():
    source_input.read(1)
    os._exit(0)
threading.Thread(target=disconnected,daemon=True).start()
exec(base64.b64decode("${Buffer.from(helper).toString("base64")}"))`;
    const args = [
      ...sshArguments(config, context),
      "--",
      config.alias,
      `python3 -c '${wrapper.replaceAll("'", "'\\''")}'`,
    ];
    return await new Promise<string>((resolve, reject) => {
      const child = spawn("ssh", args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: sshEnvironment(),
      });
      let output = "";
      const decoder = new StringDecoder("utf8");
      let bytes = 0;
      let failure: SourceError | undefined;
      const cap =
        context.limits.maxBytes * 6 + context.limits.maxFiles * 2048 + 8192;
      const stop = () => {
        failure = timer.signal.reason;
        child.kill("SIGKILL");
      };
      timer.signal.addEventListener("abort", stop, { once: true });
      child.stdout.on("data", (part: Buffer) => {
        bytes += part.length;
        if (bytes > cap) {
          failure = new SourceError(
            "LIMIT",
            "Source response exceeded transport limit",
          );
          child.kill("SIGKILL");
        } else output += decoder.write(part);
      });
      child.stderr.resume(); // Never surface remote errors, paths or credentials.
      child.stdin.on("error", () => {});
      child.once("error", () => {
        failure ??= new SourceError("UNAVAILABLE", "SSH source is unavailable");
      });
      child.once("close", (code) => {
        timer.signal.removeEventListener("abort", stop);
        if (failure) reject(failure);
        else if (code !== 0)
          reject(new SourceError("UNAVAILABLE", "SSH source is unavailable"));
        else resolve(output + decoder.end());
      });
      child.stdin.write(`${JSON.stringify(payload)}\n`);
      if (timer.signal.aborted) stop();
    });
  } finally {
    timer.dispose();
  }
}
