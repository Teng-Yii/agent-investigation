import { createServer, type RequestListener } from "node:http";
import { gzipSync } from "node:zlib";
import { afterEach, expect, test } from "vitest";
import type {
  CollectionContext,
  WebConfig,
} from "../../packages/investigation/src/sources/types.js";
import { parseWebUrl } from "../../packages/investigation/src/sources/web-policy.js";
import { webAdapter } from "../../packages/investigation/src/sources/web.js";

const cleanups: (() => Promise<void>)[] = [];
const binding = "INVESTIGATION_SOURCE_SECRET_WEB_FIXTURE";
const secret = "local-fixture+bearer/never-publish";

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function serve(handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Fixture failed");
  const origin = `http://127.0.0.1:${address.port}`;
  const config: WebConfig = { kind: "web", url: `${origin}/docs` };
  return { origin, config };
}

function context(
  limits: Partial<CollectionContext["limits"]> = {},
  signal = new AbortController().signal,
): CollectionContext {
  return {
    signal,
    limits: {
      timeoutMs: 3000,
      maxBytes: 2048,
      maxRows: 20,
      maxFiles: 10,
      maxScanBytes: 4096,
      ...limits,
    },
    resolveSecret: (name) => {
      if (name !== binding) throw new Error("Unexpected credential binding");
      return secret;
    },
  };
}

test("collects configured JSON and reports the actual GET URL, status, and media type", async () => {
  const requests: string[] = [];
  const { config, origin } = await serve((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.writeHead(200, {
      "content-type": "application/problem+json; charset=utf-8",
    });
    res.end('{"incident":"deadline exceeded","count":2}');
  });
  config.url += "?view=current&author=maintainer";
  const checked = await webAdapter.check(config, context());
  expect(checked).toMatchObject({
    ready: true,
    capabilities: ["web:read"],
    details: {
      url: `${origin}/docs?view=current&author=maintainer`,
      status: 200,
      contentType: "application/problem+json",
    },
  });
  const result = await webAdapter.collect(config, { kind: "web" }, context());
  expect(result).toEqual({
    text: '{"incident":"deadline exceeded","count":2}',
    materialKind: "document",
    truncated: false,
    metadata: {
      url: `${origin}/docs?view=current&author=maintainer`,
      status: 200,
      contentType: "application/problem+json",
      links: [],
    },
  });
  await webAdapter.collect(
    config,
    { kind: "web", path: "health?view=compact" },
    context(),
  );
  expect(requests).toEqual([
    "GET /docs?view=current&author=maintainer",
    "GET /docs?view=current&author=maintainer",
    "GET /docs/health?view=compact",
  ]);
});

test("extracts static HTML and discovers in-scope paths without fetching them", async () => {
  const requests: string[] = [];
  const { config } = await serve((req, res) => {
    requests.push(req.url ?? "");
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><html><head><title>Status</title><base href="/docs/"></head>
      <body><h1>Queue &amp; workers</h1><script src="/private/script.js">omitted script
        let s = '<a href="/docs/script-internal">fake</a>'</script><style>omitted css</style>
        <!-- <a href="/docs/in-comment">omitted comment</a> -->
        <template><a href="/docs/in-template">omitted template</a></template>
        <p>Request finished &#x2713;.</p>
        <a title="2 > 1" href="detail?since=1&amp;view=all">Read detail</a>
        <a href="/docs/report">Report</a><a href="/docs/report">Report twice</a>
        <a href="/docs/v2%2F..%2Fprivate">Untrusted encoded link</a>
        <a href="/docs/report?api_key=sensitive">Secret link</a>
        <a href="/docs/report?ticket=ST-fixture">CAS ticket link</a>
        <a href="/docs2/report">Unrelated</a><a href="//elsewhere.invalid/docs/report">External</a>
        <a href="javascript:void(0)">Untrusted scheme</a>
        <img src="/docs/image"><script>omitted unfinished script`);
  });
  const result = await webAdapter.collect(
    config,
    { kind: "web", path: "/docs/current/index" },
    context(),
  );
  expect(result.text).toContain("Queue & workers\nRequest finished ✓.");
  expect(result.text).not.toMatch(/omitted|<html|sensitive/);
  expect(result.metadata.links).toEqual([
    "/docs/detail?since=1&view=all",
    "/docs/report",
  ]);
  expect(requests).toEqual(["/docs/current/index"]);
});

test("omits links that would resolve out of scope through an HTML base URL", async () => {
  const { config } = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<head><base href="https://outside.invalid/"></head><body>
      <a href="/docs/would-be-external">External root-relative link</a>
      <a href="${config.url}/status">Same-scope absolute link</a></body>`);
  });
  const result = await webAdapter.collect(config, { kind: "web" }, context());
  expect(result.metadata.links).toEqual(["/docs/status"]);
});

test("limits the aggregate size of link hints without dropping response provenance", async () => {
  const { config } = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      Array.from(
        { length: 12 },
        (_, index) =>
          `<a href="/docs/${index}-${"a".repeat(1000)}">Result ${index}</a>`,
      ).join(" "),
    );
  });
  const result = await webAdapter.collect(
    config,
    { kind: "web" },
    context({ maxBytes: 16_000, maxScanBytes: 16_000 }),
  );
  expect(result.metadata).toMatchObject({ url: config.url, status: 200 });
  const links = result.metadata.links as string[];
  expect(links.length).toBeGreaterThan(0);
  expect(JSON.stringify(links).length).toBeLessThan(5000);
  expect(result.text).toContain("Result 11");
});

test.each([
  "http://service.invalid/docs",
  "http://127.1/docs",
  "https://user:secret@service.invalid/docs",
  "https://@service.invalid/docs",
  "https://service.invalid/docs#part",
  "https://service.invalid/docs?",
  "https://service.invalid/docs?access%5Ftoken=secret",
  "https://service.invalid/docs?%2561pi_key=secret",
  "https://service.invalid/docs?X-Amz-Credential=secret",
  "https://service.invalid/docs?client%5Fassertion=fixture",
  "https://service.invalid/docs?assertion=fixture",
  "https://service.invalid/docs?code_verifier=fixture",
  "https://service.invalid/docs?ticket=ST-fixture",
  "https://service.invalid/docs?proxy_ticket=PT-fixture",
  "https://service.invalid/docs?SAMLart=fixture",
  "https://service.invalid/docs?view=normal;token=secret",
  "https://service.invalid/docs?sig=secret",
  "https://service.invalid/docs/%2e%2e/private",
])(
  "rejects ambiguous, insecure, or credential-bearing configuration %s",
  (url) => {
    expect(() => parseWebUrl(url)).toThrow(
      expect.objectContaining({ code: "INVALID_INPUT" }),
    );
  },
);

test("enforces the configured URL length after percent-encoding", () => {
  expect(() =>
    parseWebUrl(`https://service.invalid/${"页".repeat(500)}`),
  ).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
});

test("rejects origin changes, path-prefix escapes and ambiguous encodings before requesting", async () => {
  const requests: string[] = [];
  const { config, origin } = await serve((req, res) => {
    requests.push(req.url ?? "");
    res.writeHead(200, { "content-type": "text/plain" }).end("unexpected");
  });
  const invalidPaths = [
    `${origin}/docs/item`,
    "//127.0.0.1/private",
    "/docs-other",
    "/private",
    "../private",
    "/docs/../docs/index",
    "/docs/%2e%2e/private",
    "/docs/..%2Fprivate",
    "/docs/..%5cprivate",
    "/docs/%252e%252e/private",
    "/docs/..;redirect/private",
    "/docs/..%3burl/private",
    "/docs/item?session=secret",
    "/docs/item?ticket=ST-fixture",
  ];
  for (const path of invalidPaths) {
    await expect(
      webAdapter.collect(config, { kind: "web", path }, context()),
    ).rejects.toMatchObject({
      code: expect.stringMatching(/^(INVALID_INPUT|FORBIDDEN)$/),
    });
  }
  expect(requests).toEqual([]);
});

test("rejects redirects without following the Location header or forwarding cookies", async () => {
  const requests: Array<[string | undefined, string | undefined]> = [];
  const { config } = await serve((req, res) => {
    requests.push([req.url, req.headers.cookie]);
    if (req.url === "/docs") {
      res
        .writeHead(302, {
          location: "/docs/new",
          "set-cookie": "secret=session",
        })
        .end();
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" }).end("status OK");
  });
  await expect(
    webAdapter.collect(config, { kind: "web" }, context()),
  ).rejects.toMatchObject({
    code: "UNAVAILABLE",
    hint: "redirect",
  });
  await webAdapter.collect(config, { kind: "web", path: "new" }, context());
  expect(requests).toEqual([
    ["/docs", undefined],
    ["/docs/new", undefined],
  ]);
});

test("keeps a dashboard about login failures readable", async () => {
  const { config } = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      "<title>Login failures today</title><h1>Login failures today</h1><p>12 failed requests</p>",
    );
  });
  const result = await webAdapter.collect(config, { kind: "web" }, context());
  expect(result.text).toContain("Login failures today\n12 failed requests");
  expect(result.metadata).toMatchObject({ status: 200 });
});

test("reports a Chinese SSO prompt as an unavailable sign-in page", async () => {
  const { config } = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<title>统一认证</title><h1>请先登录后继续</h1>");
  });
  await expect(webAdapter.check(config, context())).rejects.toMatchObject({
    code: "UNAVAILABLE",
    hint: "authentication",
    message: expect.stringContaining("sign-in"),
  });
  await expect(
    webAdapter.collect(config, { kind: "web" }, context()),
  ).rejects.toMatchObject({
    code: "UNAVAILABLE",
  });
});

test.each([
  [401, "text/plain", "sign in", "authentication"],
  [403, "application/json", '{"error":"forbidden"}', "authentication"],
  [500, "text/plain", "backend failed", undefined],
  [206, "text/plain", "partial response", undefined],
  [
    200,
    "text/html",
    "<html><head><title>Sign in</title></head><form><input type=password></form></html>",
    "authentication",
  ],
  [
    200,
    "text/html",
    "<p>Welcome</p><form><input name='login' type='&#112assword'></form>",
    "authentication",
  ],
  [
    200,
    "text/html",
    "<body><h1>Please sign in to continue</h1></body>",
    "authentication",
  ],
  [
    200,
    "text/html",
    '<meta http-equiv="refresh" content="0; url=/login"><p>Redirecting…</p>',
    "redirect",
  ],
  [200, "application/octet-stream", "binary file", "content"],
  [200, "text/plain", "text mislabeled as\0non-text", "content"],
  [200, "text/plain", Buffer.from([0xff]), "content"],
  [200, "text/plain; charset=unknown", "bad charset", "content"],
  [200, "application/json", '{"malformed":', "content"],
  [200, "text/html", "<script>rendered in browser only</script>", "content"],
])(
  "reports unavailable for HTTP %d / %s when the response is unusable",
  async (status, type, body, hint) => {
    const { config } = await serve((_req, res) => {
      res.writeHead(status, {
        "content-type": type,
        ...(status === 401 || status === 403
          ? { "www-authenticate": `Bearer ${secret}` }
          : {}),
      });
      res.end(body);
    });
    await expect(webAdapter.check(config, context())).rejects.toMatchObject({
      code: "UNAVAILABLE",
      hint,
      message: expect.not.stringContaining(secret),
    });
  },
);

test("uses the bound bearer on the requested origin and redacts reflected credentials from evidence", async () => {
  const { config, origin } = await serve((req, res) => {
    const bearer = req.headers.authorization ?? "";
    res.writeHead(bearer === `Bearer ${secret}` ? 200 : 401, {
      "content-type": "text/html",
      "set-cookie": "fixture-cookie-value-for-redaction",
      "x-echo": bearer,
    });
    res.end(
      `<p>protected data ${bearer}</p><a href="/docs/item?lookup=${encodeURIComponent(secret)}">Reflected secret</a>`,
    );
  });
  config.bearerBinding = binding;
  const result = await webAdapter.collect(config, { kind: "web" }, context());
  expect(result.text).toContain("protected data");
  expect(result.metadata).toMatchObject({ url: `${origin}/docs`, links: [] });
  const serialized = JSON.stringify(result);
  expect(serialized).not.toContain(secret);
  expect(serialized).not.toContain(encodeURIComponent(secret));
  expect(serialized).not.toContain("fixture-cookie-value-for-redaction");
  expect(serialized).not.toContain("x-echo");
});

test("redacts escaped bearer values in a JSON response without changing numeric evidence", async () => {
  const { config } = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      `{"incident_id":12345678901234567890,"echo":${JSON.stringify(secret).replace("+", "\\u002b")}}`,
    );
  });
  config.bearerBinding = binding;
  const result = await webAdapter.collect(config, { kind: "web" }, context());
  expect(result.text).toBe(
    '{"incident_id":12345678901234567890,"echo":"[REDACTED]"}',
  );
});

test("rejects an oversized declared response and an oversized decoded compressed response", async () => {
  const gzip = gzipSync("x".repeat(16_384));
  const { config } = await serve((req, res) => {
    if (req.url?.endsWith("/gzip")) {
      res.writeHead(200, {
        "content-type": "text/plain",
        "content-encoding": "gzip",
      });
      res.end(gzip);
    } else {
      res.writeHead(200, {
        "content-type": "text/plain",
        "content-length": 16_384,
      });
      res.end("x".repeat(16_384));
    }
  });
  for (const path of ["plain", "gzip"]) {
    await expect(
      webAdapter.collect(
        config,
        { kind: "web", path },
        context({ maxBytes: 512 }),
      ),
    ).rejects.toMatchObject({ code: "LIMIT" });
  }
});

test("stops the server stream when chunked body exceeds its byte budget", async () => {
  const disconnected = Promise.withResolvers<void>();
  const { config } = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    const timer = setInterval(() => res.write("x".repeat(128)), 15);
    res.once("close", () => {
      clearInterval(timer);
      disconnected.resolve();
    });
  });
  await expect(
    webAdapter.collect(config, { kind: "web" }, context({ maxScanBytes: 512 })),
  ).rejects.toMatchObject({ code: "LIMIT" });
  await disconnected.promise;
});

test.each([
  ["cancellation", "CANCELLED"],
  ["timeout", "LIMIT"],
])("closes a response that never ends after %s", async (mode, code) => {
  const opened = Promise.withResolvers<void>();
  const disconnected = Promise.withResolvers<void>();
  const { config } = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" }).write("first chunk");
    res.once("close", disconnected.resolve);
    opened.resolve();
  });
  const controller = new AbortController();
  const result = expect(
    webAdapter.collect(
      config,
      { kind: "web" },
      context(
        { timeoutMs: mode === "timeout" ? 250 : 3000 },
        controller.signal,
      ),
    ),
  ).rejects.toMatchObject({ code });
  await Promise.race([opened.promise, result]);
  if (mode === "cancellation") controller.abort(new Error(secret));
  await result;
  await disconnected.promise;
});
