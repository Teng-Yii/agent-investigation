import { spawn } from "node:child_process";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  type FileHandle,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { redactSourceText } from "./redaction.js";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  allowedRepositoryPath,
  repositoryFileKind,
  validateRepositoryConfig,
  validateRepositoryRequest,
} from "./repository-policy.js";
import {
  SourceError,
  type CollectionContext,
  type CollectionRequest,
  type CollectedEvidence,
  type RepositoryConfig,
  type SourceAdapter,
} from "./types.js";

type Request = Extract<CollectionRequest, { kind: "repository" }>;
type Provenance = {
  view: "worktree" | "commit";
  commit: string | null;
  ref?: string;
  dirtyAtDiscovery: boolean | null;
};
type WorktreeRoot = { path: string; dev: bigint; ino: bigint };
type View = {
  root?: WorktreeRoot;
  env: NodeJS.ProcessEnv;
  cwd: string;
  provenance: Provenance;
};
const unavailable = () =>
  new SourceError("UNAVAILABLE", "无法读取已配置的 Git 仓库或文件");
const limited = () => new SourceError("LIMIT", "仓库采集达到资源上限");
const forbidden = () =>
  new SourceError("FORBIDDEN", "路径不存在或不在可读文本范围内");
const MAX_FILE_BYTES = 1_000_000;
const INDEX_OUTPUT_LIMIT = 2 * 1024 * 1024;
const fetchProgram = `import os, resource, sys
size=int(sys.argv[1])
resource.setrlimit(resource.RLIMIT_FSIZE,(size,size))
os.execv('/usr/bin/git',['git']+sys.argv[2:])
`;
// Descriptor-relative opens keep a concurrent directory rename or symlink replacement
// from redirecting a worktree read. Only ordinary, single-link files expose bytes.
const readProgram = `import os, stat, sys
fd=os.open('/',os.O_RDONLY|os.O_DIRECTORY)
try:
    parts=sys.argv[1].strip('/').split('/')
    root_depth=int(sys.argv[3]) if len(sys.argv)>3 else -1
    for i,part in enumerate(parts):
        if i==root_depth:
            root=os.fstat(fd)
            if (root.st_dev,root.st_ino)!=(int(sys.argv[4]),int(sys.argv[5])): sys.exit(5)
        flags=os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK
        if i<len(parts)-1: flags|=os.O_DIRECTORY
        child=os.open(part,flags,dir_fd=fd)
        os.close(fd)
        fd=child
    st=os.fstat(fd)
    if not stat.S_ISREG(st.st_mode) or st.st_nlink!=1: sys.exit(3)
    limit=int(sys.argv[2])
    if st.st_size>limit: sys.exit(4)
    with os.fdopen(fd,'rb',closefd=False) as f: data=f.read(limit+1)
    if len(data)>limit: sys.exit(4)
    sys.stdout.buffer.write(data)
except OSError:
    sys.exit(3)
finally:
    os.close(fd)
`;

function command(
  program: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    signal: AbortSignal;
    max: number;
  },
): Promise<{ code: number; output: Buffer }> {
  const { signal, max, cwd, env } = options;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    let bytes = 0,
      error: Error | undefined;
    const kill = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        /* Already exited. */
      }
    };
    const cancel = () => {
      error = signal.reason;
      kill();
    };
    signal.addEventListener("abort", cancel, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > max) {
        error = limited();
        kill();
        return;
      }
      chunks.push(chunk);
    });
    child.once("error", () => {
      error = unavailable();
    });
    child.once("close", (code) => {
      signal.removeEventListener("abort", cancel);
      if (error) reject(error);
      else resolve({ code: code ?? 1, output: Buffer.concat(chunks) });
    });
  });
}
async function git(
  args: string[],
  view: Pick<View, "cwd" | "env">,
  signal: AbortSignal,
  max = INDEX_OUTPUT_LIMIT,
  allowFailure = false,
) {
  const result = await command(
    "/usr/bin/git",
    ["--no-pager", "--literal-pathspecs", ...args],
    { ...view, signal, max },
  );
  if (result.code !== 0 && !allowFailure) throw unavailable();
  return result;
}

async function copyIgnoreFile(
  source: string,
  target: string,
  view: Pick<View, "cwd" | "env">,
  signal: AbortSignal,
) {
  const contents = await command(
    "/usr/bin/python3",
    ["-I", "-S", "-c", readProgram, source, String(INDEX_OUTPUT_LIMIT)],
    { ...view, signal, max: INDEX_OUTPUT_LIMIT },
  );
  if (contents.code !== 0) throw unavailable();
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, contents.output);
}
function repositoryEnvironment(home: string): NodeJS.ProcessEnv {
  // Git cannot pick up .netrc, Git config, proxy, askpass,
  // SSH agent, system hooks or credential helpers from the operator's session.
  return {
    PATH: "/usr/bin:/bin",
    HOME: home,
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "/usr/bin/false",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_ALLOW_PROTOCOL: "",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_ATTR_NOSYSTEM: "1",
  };
}

async function readWorktreeRoot(
  root: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
) {
  const result = await git(
    ["rev-parse", "--show-toplevel"],
    { cwd: root, env: { ...env, GIT_CEILING_DIRECTORIES: dirname(root) } },
    signal,
    8192,
    true,
  );
  return result.code === 0
    ? realpath(result.output.toString().trimEnd())
    : null;
}

/** Verify just the chosen Git root. No checkout, network, hooks or file enumeration. */
export async function resolveRepositoryWorktree(location: string) {
  validateRepositoryConfig({ kind: "repository", location });
  const root = await realpath(location);
  if (
    (await readWorktreeRoot(
      root,
      repositoryEnvironment("/dev/null"),
      AbortSignal.timeout(3000),
    )) !== root
  )
    throw unavailable();
  return root;
}

async function withRepository<T>(
  config: RepositoryConfig,
  context: CollectionContext,
  work: (view: View, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  validateRepositoryConfig(config);
  const timeout = AbortSignal.timeout(context.limits.timeoutMs);
  const signal = AbortSignal.any([context.signal, timeout]);
  let scratch: string | undefined;
  let rootHandle: FileHandle | undefined,
    worktreeRoot: WorktreeRoot | undefined;
  try {
    signal.throwIfAborted();
    scratch = await mkdtemp(join(tmpdir(), "investigation-repository-"));
    const env = repositoryEnvironment(scratch);
    const bare = join(scratch, "store.git");
    const initStore = (format: string) =>
      git(
        [
          "init",
          "--quiet",
          "--bare",
          "--template=",
          "--object-format=" + format,
          bare,
        ],
        { cwd: dirname(bare), env },
        signal,
      );
    const isolated = { cwd: scratch, env: { ...env, GIT_DIR: bare } };
    let commit: string | null = null,
      dirtyAtDiscovery: boolean | null = null,
      root: string | undefined;
    if (isAbsolute(config.location)) {
      root = await realpath(config.location);
      if (!config.ref) {
        // Keep the inode alive for the entire collection, including linked checkouts.
        rootHandle = await open(
          root,
          constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
        );
        const { dev, ino } = await rootHandle.stat({ bigint: true });
        worktreeRoot = { path: root, dev, ino };
      }
      const local = { cwd: root, env };
      const worktreePath = await readWorktreeRoot(root, env, signal);
      if (worktreePath !== null) {
        if (worktreePath !== root) throw unavailable();
      } else if (
        !config.ref ||
        (
          await git(["rev-parse", "--absolute-git-dir"], local, signal, 8192)
        ).output
          .toString()
          .trimEnd() !== root
      )
        throw unavailable();

      // Plumb the real index and objects into a configuration-free repository.
      // Status/ls-files on the original .git could run a project-defined filter or fsmonitor.
      const paths = (
        await git(
          [
            "rev-parse",
            "--path-format=absolute",
            "--show-object-format",
            "--git-path",
            "objects",
            "--git-path",
            "index",
            "--git-path",
            "info/exclude",
          ],
          local,
          signal,
          32768,
        )
      ).output
        .toString()
        .trimEnd()
        .split("\n");
      const format = paths.shift();
      if (
        (format !== "sha1" && format !== "sha256") ||
        paths.length !== 3 ||
        !paths.every(isAbsolute)
      )
        throw unavailable();
      await initStore(format);
      Object.assign(isolated.env, { GIT_OBJECT_DIRECTORY: paths[0] });
      const resolved = await git(
        [
          "rev-parse",
          "--verify",
          "--end-of-options",
          (config.ref ?? "HEAD") + "^{commit}",
        ],
        local,
        signal,
        128,
        true,
      );
      if (resolved.code === 0) commit = resolved.output.toString().trim();
      else if (config.ref) throw unavailable();
      if (!config.ref) {
        Object.assign(isolated.env, {
          GIT_WORK_TREE: root,
          GIT_INDEX_FILE: paths[1],
        });
        if (commit) await writeFile(join(bare, "HEAD"), commit + "\n");
        const exclude = await lstat(paths[2]).catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return undefined;
            throw unavailable();
          },
        );
        if (exclude)
          await copyIgnoreFile(
            paths[2],
            join(bare, "info/exclude"),
            isolated,
            signal,
          );
        const override = await git(
          ["config", "--get", "--path", "core.excludesFile"],
          local,
          signal,
          4096,
          true,
        );
        if (override.code === 0) {
          const file = await realpath(
            resolve(root, override.output.toString().trimEnd()),
          );
          if (!allowedRepositoryPath(relative(root, file))) throw unavailable();
          await copyIgnoreFile(
            file,
            join(scratch, ".config/git/ignore"),
            isolated,
            signal,
          );
        } else if (override.code !== 1) throw unavailable();
        dirtyAtDiscovery =
          (
            await git(
              [
                "status",
                "--porcelain=v1",
                "-z",
                "--no-renames",
                "--ignore-submodules=all",
                "--untracked-files=normal",
              ],
              isolated,
              signal,
            )
          ).output.length > 0;
      }
    } else {
      await initStore("sha1");
      const remote = new URL(config.location);
      const fetchEnv: NodeJS.ProcessEnv = {
        ...isolated.env,
        GIT_ALLOW_PROTOCOL: remote.protocol.slice(0, -1),
      };
      if (config.authorizationBinding) {
        const header = context.resolveSecret(config.authorizationBinding);
        if (!/^(?:Bearer|Basic) [A-Za-z0-9._~+/=-]+$/i.test(header))
          throw unavailable();
        Object.assign(fetchEnv, {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "http.extraHeader",
          GIT_CONFIG_VALUE_0: "Authorization: " + header,
        });
      }
      // Force pack storage instead of expanding a remote pack into loose files.
      // Shallow fetch rejects dumb HTTP. Each child inherits a per-file write ceiling;
      // retained pack/index bytes are checked after fetch. The deadline bounds elapsed
      // time. These limits do not impose a network-byte or memory quota.
      const maxPack = context.limits.maxScanBytes;
      const fetched = await command(
        "/usr/bin/python3",
        [
          "-I",
          "-S",
          "-c",
          fetchProgram,
          String(maxPack),
          "-c",
          "credential.helper=",
          "-c",
          "http.followRedirects=false",
          "-c",
          "fetch.unpackLimit=1",
          "-c",
          "fetch.writeCommitGraph=false",
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "fetch.fsckObjects=true",
          "-c",
          "pack.threads=1",
          "fetch",
          "--quiet",
          "--no-tags",
          "--no-recurse-submodules",
          "--no-auto-maintenance",
          "--depth=1",
          "--",
          remote.href,
          config.ref ?? "HEAD",
        ],
        { cwd: scratch, env: fetchEnv, signal, max: 4096 },
      );
      if (fetched.code !== 0)
        throw new SourceError(
          "UNAVAILABLE",
          "Git 远端不可用、引用无权访问或浅克隆超过文件上限",
        );
      const packs = join(bare, "objects", "pack");
      let total = 0;
      for (const file of await readdir(packs))
        total += (await lstat(join(packs, file))).size;
      if (total > maxPack) throw limited();
      commit = (
        await git(
          ["rev-parse", "--verify", "FETCH_HEAD^{commit}"],
          isolated,
          signal,
          128,
        )
      ).output
        .toString()
        .trim();
    }
    if (commit !== null && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit))
      throw unavailable();
    const provenance: Provenance = {
      view: worktreeRoot ? "worktree" : "commit",
      commit,
      dirtyAtDiscovery,
      ...(config.ref ? { ref: config.ref } : {}),
    };
    const result = await work(
      { ...isolated, root: worktreeRoot, provenance },
      signal,
    );
    if (worktreeRoot) {
      const current = await lstat(worktreeRoot.path, { bigint: true });
      if (current.dev !== worktreeRoot.dev || current.ino !== worktreeRoot.ino)
        throw unavailable();
    }
    return result;
  } catch (error) {
    if (context.signal.aborted)
      throw new SourceError("CANCELLED", "仓库采集已取消");
    if (timeout.aborted) throw limited();
    if (error instanceof SourceError) throw error;
    throw unavailable();
  } finally {
    await Promise.all([
      rootHandle?.close(),
      scratch ? rm(scratch, { force: true, recursive: true }) : undefined,
    ]).catch(() => {
      throw unavailable();
    });
  }
}

type Entry = { path: string; oid?: string };
async function entries(
  view: View,
  request: Request,
  signal: AbortSignal,
): Promise<Entry[]> {
  const args = view.root
    ? ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]
    : ["ls-tree", "-r", "-z", view.provenance.commit!];
  if (request.path) args.push("--", request.path);
  const records = (await git(args, view, signal)).output
    .toString("utf8")
    .split("\0");
  const candidates = new Map<string, Entry>();
  for (const record of records) {
    let path = record,
      oid: string | undefined;
    const tab = record.indexOf("\t");
    if (!view.root) {
      if (tab < 0) continue;
      const header = record.slice(0, tab);
      const parsed = /^100(?:644|755) blob ([0-9a-f]+)$/.exec(header);
      if (!parsed) continue;
      path = record.slice(tab + 1);
      oid = parsed[1];
    }
    if (
      !allowedRepositoryPath(path) ||
      path.includes("\uFFFD") ||
      (request.path &&
        path !== request.path &&
        (request.action === "read" || !path.startsWith(request.path + "/")))
    )
      continue;
    candidates.set(path, { path, oid });
  }
  return [...candidates.values()].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
}
type FileContent = { text?: string; bytes: number; tooLarge?: boolean };
async function readText(
  view: View,
  entry: Entry,
  remaining: number,
  signal: AbortSignal,
): Promise<FileContent> {
  let data: Buffer;
  if (view.root) {
    const result = await command(
      "/usr/bin/python3",
      [
        "-I",
        "-S",
        "-c",
        readProgram,
        join(view.root.path, entry.path),
        String(remaining),
        String(view.root.path.split("/").filter(Boolean).length),
        String(view.root.dev),
        String(view.root.ino),
      ],
      { ...view, signal, max: remaining },
    );
    if (result.code === 4) return { bytes: 0, tooLarge: true };
    if (result.code === 3) return { bytes: 0 };
    if (result.code !== 0) throw unavailable();
    data = result.output;
  } else {
    const size = Number(
      (
        await git(["cat-file", "-s", entry.oid!], view, signal, 64)
      ).output.toString(),
    );
    if (!Number.isSafeInteger(size) || size < 0) throw unavailable();
    if (size > remaining) return { bytes: 0, tooLarge: true };
    data = (
      await git(["cat-file", "blob", entry.oid!], view, signal, remaining)
    ).output;
  }
  if (data.some((b) => b < 9 || (b > 13 && b < 32) || b === 127))
    return { bytes: data.length };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return { bytes: data.length };
  }
  if (
    /-----BEGIN (?:[A-Z0-9 ]*PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/.test(text)
  )
    return { bytes: data.length };
  return { text, bytes: data.length };
}

function newlineCount(text: string): number {
  let count = 0;
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1))
    count++;
  return count;
}

async function collect(
  view: View,
  r: Request,
  ctx: CollectionContext,
  signal: AbortSignal,
): Promise<CollectedEvidence> {
  const candidates = await entries(view, r, signal),
    limits = ctx.limits;
  const files: string[] = [],
    pieces: string[] = [];
  let offset = r.offset ?? 0,
    scannedFiles = 0,
    scanBytes = 0,
    outputBytes = 0,
    truncated = false,
    from: number | undefined,
    to: number | undefined,
    partialFile: { path: string; startLine: number } | undefined;
  function append(line: string): boolean {
    const buffer = Buffer.from(line + "\n");
    if (
      pieces.length >= limits.maxRows ||
      outputBytes + buffer.length > limits.maxBytes
    )
      return false;
    pieces.push(line);
    outputBytes += buffer.length;
    return true;
  }
  for (; offset < candidates.length; offset++) {
    signal.throwIfAborted();
    if (scannedFiles >= limits.maxFiles || scanBytes >= limits.maxScanBytes)
      break;
    const entry = candidates[offset];
    scannedFiles++;
    const file = await readText(
      view,
      entry,
      Math.min(MAX_FILE_BYTES, limits.maxScanBytes - scanBytes),
      signal,
    );
    scanBytes += file.bytes;
    if (file.tooLarge) {
      if (r.action === "read") throw limited();
      truncated = true;
      if (scanBytes > 0) break;
      continue;
    }
    if (file.text === undefined) continue;
    if (r.action === "list") {
      if (!append(entry.path)) {
        if (!files.length) throw limited();
        break;
      }
      files.push(entry.path);
      continue;
    }
    // A range or individual search hit can lie inside a sensitive parent object.
    // Redact the complete file before either operation removes that context.
    const safeText = redactSourceText(file.text);
    if (
      safeText !== file.text &&
      newlineCount(safeText) !== newlineCount(file.text)
    ) {
      throw new SourceError("UNAVAILABLE", "文件脱敏后无法保留原始行号");
    }
    let matched = false,
      full = false,
      cursor = 0,
      lineNo = 0;
    while (cursor < safeText.length && lineNo < (r.endLine ?? Infinity)) {
      lineNo++;
      const lf = safeText.indexOf("\n", cursor);
      const end = lf < 0 ? safeText.length : lf;
      const content = safeText.slice(cursor, end).replace(/\r$/, "");
      cursor = end + 1;
      if (
        lineNo < (r.startLine ?? 1) ||
        (r.action === "search" && !content.includes(r.query!))
      )
        continue;
      const line = entry.path + ":" + lineNo + ": " + content;
      if (!append(line)) {
        full = true;
        truncated = true;
        if (!pieces.length) {
          pieces.push(
            new TextDecoder().decode(
              Buffer.from(line).subarray(0, limits.maxBytes),
              { stream: true },
            ),
          );
          matched = true;
          from = to = lineNo;
        }
        partialFile = { path: entry.path, startLine: lineNo };
        break;
      }
      matched = true;
      from ??= lineNo;
      to = lineNo;
    }
    if (matched || r.action === "read") files.push(entry.path);
    if (full) {
      if (matched) offset++;
      break;
    }
  }
  if (r.action === "read" && !files.length) throw forbidden();
  const next = offset < candidates.length && r.action !== "read";
  return {
    materialKind:
      r.action === "read" ? repositoryFileKind(r.path!) : "document",
    text: pieces.join("\n"),
    truncated: truncated || next,
    metadata: {
      ...view.provenance,
      action: r.action,
      ...(r.path ? { path: r.path } : {}),
      files,
      scannedFiles,
      scanBytes,
      ...(r.action === "list"
        ? { codeFiles: files.filter((f) => repositoryFileKind(f) === "code") }
        : {}),
      ...(next ? { nextOffset: offset } : {}),
      ...(partialFile ? { partialFile } : {}),
      ...(r.action === "read" && from !== undefined
        ? { startLine: from, endLine: to }
        : {}),
    },
  };
}
export const repositoryAdapter: SourceAdapter<RepositoryConfig> = {
  check(config, ctx) {
    return withRepository(config, ctx, async (view) => ({
      ready: true,
      capabilities: ["repository"],
      details: view.provenance,
    }));
  },
  async collect(config, request, ctx) {
    if (request.kind !== "repository")
      throw new SourceError("INVALID_INPUT", "仓库读取参数无效");
    validateRepositoryRequest(request);
    return withRepository(config, ctx, (view, signal) =>
      collect(view, request, ctx, signal),
    );
  },
};
