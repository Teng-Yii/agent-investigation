import { SourceError } from "./types.js";

const absolute = /^https?:\/\/([^/?#]+)([^?#]*)(\?[^#]+)?$/i;
const scheme = /^[a-z][a-z\d+.-]*:/i;
const unsafeUrl = /[\s\p{Cc}\\#]/u;
const unsafeSegment = /[\\/%?#;\p{Cc}]/u;
const credentialKey =
  /password|passwd|secret|token|apikey|privatekey|accesskey|credential|authorization|authentication|session|cookie|signature|^auth(?:header|key|code)?$|^x(?:amz|goog)/;
const credentialParameters = new Set([
  "assertion",
  "clientassertion",
  "code",
  "codeverifier",
  "jwt",
  "key",
  "pgtiou",
  "proxyticket",
  "samlart",
  "samlresponse",
  "serviceticket",
  "sig",
  "ticket",
]);

function invalid(): never {
  throw new SourceError("INVALID_INPUT", "Invalid web source URL or path.");
}

function validateText(raw: string) {
  if (
    typeof raw !== "string" ||
    !raw ||
    raw.length > 2048 ||
    unsafeUrl.test(raw) ||
    /%(?![a-f\d]{2})/i.test(raw)
  )
    invalid();
}

function validatePath(path: string) {
  if (path.includes("//")) invalid();
  for (const segment of path.split("/")) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment).normalize("NFKC");
    } catch {
      return invalid();
    }
    // Check the raw path before URL parsing can remove dot segments.
    if (
      decoded === "." ||
      decoded === ".." ||
      decoded.trim() !== decoded ||
      unsafeSegment.test(decoded)
    )
      invalid();
  }
}

function validateQuery(url: URL) {
  if (url.search.includes(";")) invalid();
  for (const key of url.searchParams.keys()) {
    const normalized = key
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[^\da-z]/g, "");
    if (
      /[%\p{Cc}\ufffd]/u.test(key) ||
      credentialKey.test(normalized) ||
      credentialParameters.has(normalized)
    )
      invalid();
  }
}

export function parseWebUrl(raw: string): URL {
  validateText(raw);
  const parts = absolute.exec(raw);
  if (!parts || /[@%]/.test(parts[1])) return invalid();
  validatePath(parts[2]);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return invalid();
  }
  if (
    url.href.length > 2048 ||
    (url.protocol === "http:" &&
      !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(parts[1]))
  )
    invalid();
  validateQuery(url);
  return url;
}

function prefix(configured: URL): string {
  return configured.pathname.replace(/\/$/, "");
}

function inScope(configured: URL, target: URL) {
  const path = prefix(configured);
  return (
    target.origin === configured.origin &&
    (target.pathname === configured.pathname ||
      target.pathname.startsWith(`${path}/`))
  );
}

export function resolveWebUrl(configured: string, path?: string): URL {
  const base = parseWebUrl(configured);
  if (path === undefined) return base;
  validateText(path);
  if (scheme.test(path) || path.startsWith("//")) return invalid();
  const relative = path.startsWith("?")
    ? base.pathname + path
    : path.startsWith("/")
      ? path
      : `${prefix(base)}/${path}`;
  const target = parseWebUrl(base.origin + relative);
  if (!inScope(base, target))
    throw new SourceError(
      "FORBIDDEN",
      "Web path is outside the configured scope.",
    );
  return target;
}

function pageReference(raw: string, relativeTo: URL): URL {
  validateText(raw);
  if (scheme.test(raw)) return parseWebUrl(raw);
  if (raw.startsWith("//")) return parseWebUrl(relativeTo.protocol + raw);
  if (raw.endsWith("?")) return invalid();
  validatePath(raw.split("?")[0]);
  return parseWebUrl(new URL(raw, relativeTo).href);
}

export function webLinkHints(
  configured: URL,
  requested: URL,
  baseHref: string | undefined,
  hrefs: string[],
  maxLinks: number,
  safe: (url: string) => boolean,
): string[] {
  let pageBase: URL | undefined = requested;
  if (baseHref) {
    try {
      pageBase = pageReference(baseHref, requested);
    } catch {
      pageBase = undefined;
    }
  }
  const links = new Set<string>();
  let remaining = 4096;
  for (const href of hrefs) {
    if (links.size >= maxLinks) break;
    try {
      const target = pageBase
        ? pageReference(href, pageBase)
        : parseWebUrl(href);
      const hint = target.pathname + target.search;
      if (!inScope(configured, target) || !safe(target.href) || links.has(hint))
        continue;
      const size = Buffer.byteLength(JSON.stringify(hint)) + 1;
      if (size > remaining) continue;
      links.add(hint);
      remaining -= size;
    } catch {
      // A page can contain invalid or out-of-scope links.
    }
  }
  return [...links];
}
