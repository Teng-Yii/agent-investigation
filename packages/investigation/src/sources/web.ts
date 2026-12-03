import {
  SourceError,
  WEB_READ_REQUEST,
  type CollectionContext,
  type SourceAdapter,
  type WebConfig,
} from "./types.js";
import { parseWebUrl, resolveWebUrl, webLinkHints } from "./web-policy.js";

const block = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "br",
  "dd",
  "div",
  "dl",
  "dt",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "tbody",
  "td",
  "th",
  "tr",
  "ul",
]);
const rawElements = new Set([
  "iframe",
  "noembed",
  "noscript",
  "script",
  "style",
  "textarea",
  "title",
  "xmp",
]);
const loginLabel =
  /^(?:(?:please\s+)?(?:sign|log)[ -]?(?:in|on)(?: required)?|single sign[ -]?on|authentication required|access denied|统一认证|身份验证|登录|登入)$/i;
const loginPrompt =
  /^(?:(?:please\s+)?(?:sign|log)[ -]?(?:in|on)\s+(?:to|with|using)\s+\S|请(?:先)?(?:登录|登入|认证)(?:$|[\s后以再才并]))/i;
const entities: Record<string, string> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  nbsp: " ",
  quot: '"',
};

function unescapeHtml(text: string): string {
  return text.replace(
    /&(?:#(x[a-f\d]+|\d+);?|(amp|apos|gt|lt|nbsp|quot);)/gi,
    (entity, code: string | undefined, named: string) => {
      if (!code) return entities[named.toLowerCase()];
      const hex = code[0].toLowerCase() === "x";
      const number = Number.parseInt(code.slice(hex ? 1 : 0), hex ? 16 : 10);
      return number > 0 &&
        number <= 0x10ffff &&
        !(number >= 0xd800 && number <= 0xdfff)
        ? String.fromCodePoint(number)
        : entity;
    },
  );
}

function attribute(tag: string, name: string) {
  const pattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  for (const match of tag.matchAll(pattern)) {
    if (match[1].toLowerCase() === name)
      return unescapeHtml(match[2] ?? match[3] ?? match[4] ?? "").trim();
  }
}

function tagEnd(html: string, start: number): number {
  for (let i = start; i < html.length; i++) {
    const char = html[i];
    if (char === ">") return i;
    if (char === '"' || char === "'") {
      const quote = html.indexOf(char, i + 1);
      if (quote === -1) break;
      i = quote;
    }
  }
  return -1;
}

// A static heuristic for recognizable title and opening-text prompts.
// It cannot establish authentication when a page uses custom wording or browser rendering.
function looksLikeLogin(text: string): boolean {
  const heading = text
    .trim()
    .split(/\r?\n|[|:：–—]|\s+-\s+/, 1)[0]
    .trim();
  return loginLabel.test(heading) || loginPrompt.test(heading);
}

function staticHtml(html: string) {
  const tag = /<!--|<!|<\?|<\/?([a-z][a-z\d:-]*)(?=[\s/>])/gi;
  const hrefs: string[] = [];
  const visible: string[] = [];
  let cursor = 0;
  let templateDepth = 0;
  let inHead = false;
  let baseHref: string | undefined;
  let login = false;
  let redirect = false;
  let match: RegExpExecArray | null;
  while ((match = tag.exec(html))) {
    if (!inHead && !templateDepth)
      visible.push(html.slice(cursor, match.index));
    const comment = match[0] === "<!--";
    const end = comment
      ? html.indexOf("-->", tag.lastIndex)
      : tagEnd(html, tag.lastIndex);
    if (end < 0) {
      cursor = html.length;
      break;
    }
    const attrs = html.slice(tag.lastIndex, end);
    tag.lastIndex = cursor = end + (comment ? 3 : 1);
    const name = match[1]?.toLowerCase();
    if (!name) continue;
    const closing = match[0].startsWith("</");
    if (name === "head") inHead = !closing;
    if (name === "template")
      templateDepth = Math.max(0, templateDepth + (closing ? -1 : 1));
    if (!closing && rawElements.has(name)) {
      const closeTag = new RegExp(`</${name}(?=[\\s/>])`, "gi");
      closeTag.lastIndex = cursor;
      const close = closeTag.exec(html);
      if (!templateDepth && name === "title")
        login ||= looksLikeLogin(
          unescapeHtml(html.slice(cursor, close?.index)),
        );
      if (!close) {
        cursor = html.length;
        break;
      }
      tag.lastIndex = cursor = close.index;
      continue;
    }
    if (closing || templateDepth) {
      if (!templateDepth && block.has(name)) visible.push("\n");
      continue;
    }
    if (name === "base") baseHref ??= attribute(attrs, "href");
    if (
      name === "meta" &&
      attribute(attrs, "http-equiv")?.toLowerCase() === "refresh"
    )
      redirect = true;
    if (
      name === "input" &&
      attribute(attrs, "type")?.toLowerCase() === "password"
    )
      login = true;
    if (!inHead && name === "a") {
      const href = attribute(attrs, "href");
      if (href) hrefs.push(href);
    }
    if (block.has(name)) visible.push("\n");
  }
  if (!inHead && !templateDepth) visible.push(html.slice(cursor));
  const text = unescapeHtml(visible.join(""))
    .replace(/[^\S\n]+/g, " ")
    .replace(/ *(?:\n *)+/g, "\n")
    .trim();
  return {
    text,
    hrefs,
    baseHref,
    redirect,
    login: login || looksLikeLogin(text),
  };
}

function unavailable(message: string, hint?: SourceError["hint"]) {
  return new SourceError("UNAVAILABLE", message, hint);
}

function positive(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1)
    throw new SourceError("INVALID_INPUT", "Invalid web source limit.");
  return value;
}

function bearer(
  config: WebConfig,
  context: CollectionContext,
): string | undefined {
  if (!config.bearerBinding) return undefined;
  try {
    const token = context.resolveSecret(config.bearerBinding);
    if (token && token.length <= 8192 && /^[\x21-\x7e]+$/.test(token))
      return token;
  } catch {
    // Credential resolver errors may contain private configuration.
  }
  throw unavailable("Web credential binding is unavailable.");
}

function responseType(header: string) {
  const contentType = header.split(";", 1)[0].trim().toLowerCase();
  const html =
    contentType === "text/html" || contentType === "application/xhtml+xml";
  const json = /^application\/(?:json|[a-z\d.+_-]+\+json)$/.test(contentType);
  if (!html && !json && !/^text\/[a-z\d.+_-]+$/.test(contentType))
    throw unavailable(
      "Web source did not return text, HTML or JSON.",
      "content",
    );
  const charset = /;\s*charset\s*=\s*(?:"([^"]*)"|([^;\s]+))/i.exec(header);
  try {
    const decoder = new TextDecoder(charset?.[1] ?? charset?.[2] ?? "utf-8", {
      fatal: true,
    });
    return { contentType, decoder, html, json };
  } catch {
    throw unavailable(
      "Web source returned an unsupported text encoding.",
      "content",
    );
  }
}

async function responseText(
  response: Response,
  decoder: TextDecoder,
  bytes: number,
) {
  const length = response.headers.get("content-length");
  if (length && Number(length) > bytes)
    throw new SourceError("LIMIT", "Web response exceeds the byte limit.");
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: string[] = [];
  let read = 0;
  const decode = (chunk?: Uint8Array) => {
    try {
      return decoder.decode(chunk, { stream: chunk !== undefined });
    } catch {
      throw unavailable(
        "Web source returned invalid text encoding.",
        "content",
      );
    }
  };
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      read += next.value.byteLength;
      if (read > bytes)
        throw new SourceError("LIMIT", "Web response exceeds the byte limit.");
      chunks.push(decode(next.value));
    }
    return chunks.join("") + decode();
  } finally {
    reader.releaseLock();
  }
}

async function readWeb(
  config: WebConfig,
  path: string | undefined,
  context: CollectionContext,
) {
  const url = resolveWebUrl(config.url, path);
  const bytes = Math.min(
    positive(context.limits.maxBytes),
    positive(context.limits.maxScanBytes),
    1_048_576,
  );
  const maxLinks = Math.min(positive(context.limits.maxRows), 50);
  const timeout = Math.min(positive(context.limits.timeoutMs), 120_000);
  const cancelled = () =>
    new SourceError("CANCELLED", "Web source request was cancelled.");
  if (context.signal.aborted) throw cancelled();
  const token = bearer(config, context);
  const redact = (value: string) => {
    if (!token) return value;
    return value
      .replaceAll(token, "[REDACTED]")
      .replaceAll(encodeURIComponent(token), "[REDACTED]");
  };
  const controller = new AbortController();
  const signal = AbortSignal.any([
    controller.signal,
    context.signal,
    AbortSignal.timeout(timeout),
  ]);
  try {
    const response = await fetch(url, {
      method: "GET",
      redirect: "manual",
      credentials: "omit",
      headers: {
        Accept: "text/*, application/json, application/xhtml+xml",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      signal,
    });
    if (response.status === 401 || response.status === 403)
      throw unavailable(
        `Web source requires authorized access (HTTP ${response.status}).`,
        "authentication",
      );
    if (response.status >= 300 && response.status < 400)
      throw unavailable(
        `Web source returned a redirect (HTTP ${response.status}).`,
        "redirect",
      );
    if (!response.ok || response.status === 206)
      throw unavailable(
        `Web source returned an unusable response (HTTP ${response.status}).`,
      );
    const { contentType, decoder, html, json } = responseType(
      response.headers.get("content-type") ?? "",
    );
    let text = await responseText(response, decoder, bytes);
    if (/(?![\t\n\r])\p{Cc}/u.test(text))
      throw unavailable("Web source returned non-text data.", "content");
    let links: string[] = [];
    if (html) {
      const page = staticHtml(text);
      if (page.login)
        throw unavailable(
          "Web source returned a sign-in page.",
          "authentication",
        );
      if (page.redirect)
        throw unavailable("Web source returned an HTML redirect.", "redirect");
      text = page.text;
      links = webLinkHints(
        parseWebUrl(config.url),
        url,
        page.baseHref,
        page.hrefs,
        maxLinks,
        (candidate) => {
          if (!token) return true;
          return (
            redact(candidate) === candidate &&
            !decodeURIComponent(candidate).includes(token)
          );
        },
      );
    } else if (json) {
      try {
        JSON.parse(text);
      } catch {
        throw unavailable("Web source returned invalid JSON.", "content");
      }
      if (token) {
        // Unescape JSON string values and keys without rewriting numbers or line breaks.
        text = text.replace(/"(?:[^"\\]|\\.)*"/gs, (quoted) => {
          const value = JSON.parse(quoted) as string;
          const safe = redact(value);
          return safe === value ? quoted : JSON.stringify(safe);
        });
      }
    }
    if (!text.trim())
      throw unavailable(
        "Web source returned no usable static text.",
        "content",
      );
    return {
      text: redact(text),
      details: {
        url: redact(url.href),
        status: response.status,
        contentType: redact(contentType),
      },
      links,
    };
  } catch (error) {
    if (context.signal.aborted) throw cancelled();
    if (signal.aborted)
      throw new SourceError("LIMIT", "Web request timed out.");
    if (error instanceof SourceError) throw error;
    throw unavailable("Could not read a static response from the web source.");
  } finally {
    // Terminate undrained connections on HTTP errors, overflow, and decode failures.
    controller.abort();
  }
}

export const webAdapter: SourceAdapter<WebConfig> = {
  async check(config, context) {
    const { details } = await readWeb(config, undefined, context);
    return { ready: true, capabilities: ["web:read"], details };
  },
  async collect(config, request, context) {
    if (
      request.kind !== "web" ||
      (request.action !== undefined &&
        request.action !== WEB_READ_REQUEST.action)
    )
      throw new SourceError("INVALID_INPUT", "Invalid web collection request.");
    const { text, details, links } = await readWeb(
      config,
      request.path,
      context,
    );
    return {
      text,
      materialKind: "document",
      truncated: false,
      metadata: { ...details, links },
    };
  },
};
