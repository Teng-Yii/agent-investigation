import { isAbsolute } from "node:path";
import {
  SourceError,
  type CollectionRequest,
  type RepositoryConfig,
} from "./types.js";

type Request = Extract<CollectionRequest, { kind: "repository" }>;
const invalid = (): never => {
  throw new SourceError("INVALID_INPUT", "仓库地址、引用或读取参数无效");
};
const control = (s: string) =>
  [...s].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);

export function validateRepositoryConfig(config: RepositoryConfig): void {
  const { location, ref, authorizationBinding } = config;
  if (
    typeof location !== "string" ||
    !location ||
    location.length > 2048 ||
    location.trim() !== location ||
    control(location) ||
    location.includes("\\")
  )
    invalid();
  if (isAbsolute(location)) {
    if (
      location.startsWith("//") ||
      location.split("/").includes("..") ||
      authorizationBinding !== undefined
    )
      invalid();
  } else {
    let url: URL;
    try {
      url = new URL(location);
    } catch {
      return invalid();
    }
    if (
      !/^https?:\/\//i.test(location) ||
      /[?#]/.test(location) ||
      location.split("/")[2]?.includes("@") ||
      url.username ||
      url.password ||
      /%(?:00|0a|0d|2f|5c)/i.test(location) ||
      !(
        url.protocol === "https:" ||
        (url.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
      )
    )
      invalid();
    if (
      authorizationBinding !== undefined &&
      !(
        typeof authorizationBinding === "string" &&
        /^INVESTIGATION_SOURCE_SECRET_[A-Z0-9_]{1,80}$/.test(
          authorizationBinding,
        )
      )
    )
      invalid();
  }
  if (
    ref !== undefined &&
    (typeof ref !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9_./-]{0,199}$/.test(ref) ||
      ref.includes("..") ||
      ref.endsWith(".") ||
      ref
        .split("/")
        .some((p) => !p || p.startsWith(".") || p.endsWith(".lock")))
  )
    invalid();
}

const excludedDir = new Set([
  ".git",
  ".hg",
  ".svn",
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".kube",
  ".docker",
  ".config",
  "node_modules",
  "vendor",
  "dist",
  "build",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  ".pnpm-store",
]);
const excludedFile =
  /(?:^\.env(?:rc|[._-]|$)|^\.?(?:netrc|npmrc|pypirc|yarnrc|gitconfig|gitcredentials|git-credentials|gitmodules|htpasswd|auth\.json|service[_-]?account)(?:[._-]|$)|^(?:id_(?:rsa|ed25519|ecdsa|dsa)|authorized_keys)(?:[._-]|$)|credential|(?:^|[._-])(?:secrets?|passwords?|private[_-]?key|api[_-]?keys?|(?:access[_-]?)?tokens?)(?:[._-]|$)|\.(?:pem|key|pfx|p12|jks|keystore|kdbx)$)/i;
export function allowedRepositoryPath(path: string): boolean {
  return (
    typeof path === "string" &&
    !!path &&
    path.length <= 1024 &&
    !control(path) &&
    !path.includes("\\") &&
    path.split("/").every((s) => {
      const p = s.normalize("NFKC").toLowerCase();
      return (
        !!p &&
        p !== "." &&
        p !== ".." &&
        !excludedDir.has(p) &&
        !excludedFile.test(p)
      );
    })
  );
}
export function repositoryFileKind(path: string): "code" | "document" {
  return /(?:\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|kts|c|cc|cpp|cxx|h|hpp|cs|swift|rb|php|sh|bash|zsh|sql|lua|scala|r|dart|vue|svelte|html|css|scss|proto)|(?:^|\/)(?:Dockerfile|Makefile))$/i.test(
    path,
  )
    ? "code"
    : "document";
}
export function validateRepositoryRequest(request: Request): void {
  const r = request;
  if (
    r.kind !== "repository" ||
    !["list", "search", "read"].includes(r.action) ||
    (r.path !== undefined && !allowedRepositoryPath(r.path)) ||
    (r.action === "read" && !r.path) ||
    (r.action === "search" &&
      (typeof r.query !== "string" ||
        !r.query ||
        r.query.length > 200 ||
        control(r.query))) ||
    (r.action !== "search" && r.query !== undefined) ||
    (r.offset !== undefined &&
      (r.action === "read" ||
        !Number.isSafeInteger(r.offset) ||
        r.offset < 0)) ||
    [r.startLine, r.endLine].some(
      (n) =>
        n !== undefined &&
        (r.action !== "read" || !Number.isSafeInteger(n) || n < 1),
    ) ||
    (r.endLine !== undefined && r.endLine < (r.startLine ?? 1))
  )
    invalid();
}
