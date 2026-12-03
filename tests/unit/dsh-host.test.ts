import { Context } from "@deepseek-ai/cordis";
import Gateway from "@deepseek-ai/dsh-api-gateway";
import RemoteAccess from "@deepseek-ai/dsh-api-remote-access";
import { HostConnectionService } from "@deepseek-ai/dsh-client-connection";
import Registry from "@deepseek-ai/dsh-typert-registry";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as host from "../../packages/dsh-investigation/host.mjs";

const origin = "http://127.0.0.1:4330";
const id = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
let ctx: Context;
let disposeHost: () => Promise<void>;
let calls: { path: string; method: string }[];
let accounts: Map<string, string>;
let serial = 0;
// A synthetic Team HTTP endpoint exercises the cookie, Origin and CSRF contract.
// The DSH registry, Gateway, Peer and shared RPC carrier below are the pinned implementations.
async function upstream(url: string | URL, init: RequestInit = {}) {
  const target = new URL(url);
  if (target.origin !== origin || !target.pathname.startsWith("/api/team/"))
    throw new Error("unexpected destination");
  const path = target.pathname.slice(10) + target.search;
  const headers = new Headers(init.headers);
  const method = init.method ?? "GET";
  calls.push({ path, method });
  const failed = (status: number, code: string) =>
    Response.json({ error: "合成业务拒绝", code }, { status });
  if (method === "POST" && headers.get("origin") !== origin)
    return failed(403, "FORBIDDEN");
  if (init.redirect !== "error")
    throw new Error("upstream redirects must be disabled");
  if (path === "login" || path === "local-session") {
    const personal = path === "local-session";
    const data = JSON.parse(String(init.body));
    if (personal) expect(data).toEqual({});
    else if (data.password !== "fixture") return failed(401, "UNAUTHENTICATED");
    const username = personal ? "local-owner" : data.username;
    const cookie =
      (personal ? "team_personal_4330=" : "team_session=") +
      (++serial).toString(16).padStart(64, "0");
    accounts.set(cookie, username);
    return Response.json(personal ? { localPersonal: true } : { ok: true }, {
      headers: {
        "set-cookie": cookie + "; HttpOnly; SameSite=Strict; Path=/",
      },
    });
  }
  const cookie = headers.get("cookie") ?? "";
  const user = accounts.get(cookie);
  if (!user) return failed(401, "UNAUTHENTICATED");
  if (method === "POST" && headers.get("x-csrf-token") !== "a".repeat(64))
    return failed(403, "FORBIDDEN");
  if (path === "me")
    return Response.json({
      user: { id: user },
      ...(user === "local-owner" ? { localPersonal: true } : {}),
      csrf: "a".repeat(64),
      modelMode: "demo",
      modelEnabled: true,
    });
  if (path === "logout") {
    accounts.delete(cookie);
    return Response.json({ ok: true });
  }
  if (path.startsWith("projects/"))
    return Response.json([
      { id, name: "合成源", revision: 2, config: { internalOnly: true } },
    ]);
  if (path.startsWith("personal/basis?"))
    return Response.json([
      {
        id,
        revision: 3,
        name: "流程",
        kind: "procedure",
        enabled: true,
        projectId: other,
        environment: "本地",
        content: "private body",
        futureField: "private metadata",
      },
    ]);
  if (path === "incidents/" + other) return failed(403, "FORBIDDEN");
  return Response.json({
    actor: user,
    path,
    body: init.body ? JSON.parse(String(init.body)) : null,
  });
}

async function rpc(
  method: string,
  input: unknown,
  peer = ctx.get("connection").browserPeer,
) {
  const endpoint = "investigationWorkbench/" + method;
  const request = new Request("http://127.0.0.1/api/" + endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "client-request",
      rpcId: "test",
      method: endpoint,
      payload: { args: { input } },
    }),
  });
  const response = await ctx
    .get("connection")
    .createSharedFetchHandler("/api")
    .fetch(request, peer);
  expect(response.status, "DSH should own the endpoint").toBe(200);
  return (await response.json()).result;
}
const login = (username: string) =>
  rpc("login", { username, password: "fixture" });
beforeEach(async () => {
  accounts = new Map();
  calls = [];
  vi.stubGlobal("fetch", upstream);
  ctx = new Context();
  // Admission is already complete at the shared channel boundary.
  new HostConnectionService(ctx, [], {} as never);
  await ctx.plugin(Registry);
  await ctx.plugin(RemoteAccess);
  await ctx.plugin(Gateway);
  const fiber = ctx.plugin(host);
  await fiber;
  disposeHost = () => fiber.dispose();
});
afterEach(async () => {
  await ctx.fiber.dispose();
  vi.unstubAllGlobals();
});

test("local entry takes no identity input, requires the interactive owner peer and only returns an opaque handle", async () => {
  const sdk = ctx
    .get("connection")
    .createPeer({ principal: { kind: "owner" }, interactions: "answer" });
  expect((await rpc("connectLocal", {}, sdk)).error.code).toBe("FORBIDDEN");
  expect((await rpc("connectLocal", { username: "another" })).error.code).toBe(
    "INVALID_INPUT",
  );
  expect(calls).toHaveLength(0);
  const { value } = await rpc("connectLocal", {});
  expect(value).toEqual({ origin, handle: expect.any(String) });
  const identity = (await rpc("request", { handle: value.handle, path: "me" }))
    .value;
  expect(identity).toEqual({
    user: { id: "local-owner" },
    localPersonal: true,
    modelEnabled: true,
    modelMode: "demo",
  });
  expect(calls.map((c) => c.path)).toEqual(["local-session", "me", "me"]);
  expect(
    (
      await rpc("request", {
        handle: value.handle,
        path: "personal/model-setup",
        data: {},
      })
    ).error.code,
  ).toBe("INVALID_INPUT");
});

test("a remotely exposed DSH carrier cannot bootstrap or retain a local personal handle", async () => {
  const { value } = await rpc("connectLocal", {});
  let advertised = "https://remote.invalid/";
  ctx.provide("webApp", { getAdvertisedUrl: () => advertised });
  const count = calls.length;
  expect((await rpc("connectLocal", {})).value).toBeNull();
  expect(calls).toHaveLength(count);
  expect(
    (await rpc("request", { handle: value.handle, path: "me" })).error.code,
  ).toBe("FORBIDDEN");
  advertised = origin;
  expect((await rpc("connectLocal", {})).value.handle).toBeTypeOf("string");
  const connection = ctx.get("connection");
  Object.defineProperty(connection, "allowsRemoteAuthorities", {
    value: true,
    configurable: true,
  });
  expect((await rpc("connectLocal", {})).value).toBeNull();
});

test("the shared Gateway uses separate business accounts on one browser Peer and checks revocation on reads", async () => {
  const a = await login("one"),
    b = await login("two");
  expect(a.value).toEqual({
    handle: expect.stringMatching(/^[A-Za-z0-9_-]{43,}$/),
    origin,
  });
  expect(b.value.handle).not.toBe(a.value.handle);
  for (const [session, user] of [
    [a, "one"],
    [b, "two"],
  ]) {
    const me = await rpc("request", {
      handle: session.value.handle,
      path: "me",
    });
    expect(me.value).toEqual({
      user: { id: user },
      modelMode: "demo",
      modelEnabled: true,
    });
    const boot = await rpc("request", {
      handle: session.value.handle,
      path: "personal/workspace",
      data: {},
    });
    expect(boot.value.actor).toBe(user);
  }
  expect(
    (
      await rpc("request", {
        handle: a.value.handle,
        path: "incidents/" + other,
      })
    ).error.code,
  ).toBe("FORBIDDEN");
  accounts.clear();
  expect(
    (await rpc("request", { handle: a.value.handle, path: "me" })).error.code,
  ).toBe("UNAUTHENTICATED");
});

test("only the interactive browser Peer can log in or use a handle, including when SDK clients claim the owner role", async () => {
  const sdk = ctx
    .get("connection")
    .createPeer({ principal: { kind: "owner" }, interactions: "answer" });
  expect(
    (
      await rpc(
        "login",
        {
          username: "forged",
          password: "fixture",
          peer: ctx.get("connection").browserPeer.id,
        },
        sdk,
      )
    ).error.code,
  ).toBe("FORBIDDEN");
  expect(calls).toHaveLength(0);
  const {
    value: { handle },
  } = await login("one");
  const count = calls.length;
  expect((await rpc("request", { handle, path: "me" }, sdk)).error.code).toBe(
    "FORBIDDEN",
  );
  expect((await rpc("logout", { handle }, sdk)).error.code).toBe("FORBIDDEN");
  expect((await rpc("request", { path: "me" })).error.code).toBe(
    "UNAUTHENTICATED",
  );
  expect(calls).toHaveLength(count);
});

test("forwards only the supported Team read and write operations and removes source connection configuration", async () => {
  const {
    value: { handle },
  } = await login("one");
  const runPath = "incidents/" + id + "/investigations/" + other;
  for (const path of ["incidents/" + id, runPath]) {
    expect((await rpc("request", { handle, path })).value.path).toBe(path);
  }
  for (const path of [
    "personal/drafts",
    "personal/investigations",
    runPath + "/continue",
  ]) {
    expect(
      (await rpc("request", { handle, path, data: { question: "合成" } })).value
        .body,
    ).toEqual({ question: "合成" });
  }
  for (const suffix of [
    "",
    "?environment=local",
    "?environment=" + encodeURIComponent("本地环境"),
  ]) {
    const path = "projects/" + id + "/sources" + suffix;
    expect((await rpc("request", { handle, path })).value).toEqual([
      { id, name: "合成源", revision: 2 },
    ]);
    expect(calls.at(-1)?.path).toBe(path);
  }
  const basisPath =
    "personal/basis?projectId=" +
    other +
    "&environment=" +
    encodeURIComponent("本地");
  expect((await rpc("request", { handle, path: basisPath })).value).toEqual([
    {
      id,
      revision: 3,
      name: "流程",
      kind: "procedure",
      enabled: true,
      projectId: other,
      environment: "本地",
    },
  ]);
  expect(calls.at(-1)).toEqual({ path: basisPath, method: "GET" });
  const count = calls.length;
  for (const [path, data] of [
    ["me", {}],
    ["personal/workspace", undefined],
    ["personal/investigations", null],
    ["users", {}],
    ["http://127.0.0.1/me", undefined],
    ["../me", undefined],
    ["projects/" + id + "/sources?environment=dev&other=1", undefined],
    [runPath + "/continue/extra", {}],
    ["incidents/%2e%2e/me", undefined],
    [runPath + "#fragment", undefined],
    ["personal/drafts?", {}],
    [basisPath, {}],
    [basisPath + "&other=1", undefined],
    ["personal/basis?projectId=invalid&environment=local", undefined],
    ["personal/basis?projectId=" + id + "&environment=%0A", undefined],
    ["personal/basis?projectId=" + id + "&environment=", undefined],
  ]) {
    expect((await rpc("request", { handle, path, data })).ok).toBe(false);
  }
  expect(calls).toHaveLength(count);
});

test("logout and plugin disposal revoke upstream sessions, and the peer cannot reuse an old handle", async () => {
  expect(
    (await rpc("login", { username: "bad", password: "wrong" })).error.code,
  ).toBe("UNAUTHENTICATED");
  const first = await login("one");
  const second = await login("two");
  expect((await rpc("logout", { handle: first.value.handle })).value).toEqual({
    ok: true,
  });
  expect([...accounts.values()]).toEqual(["two"]);
  expect(
    (await rpc("request", { handle: first.value.handle, path: "me" })).error
      .code,
  ).toBe("UNAUTHENTICATED");
  expect(
    (await rpc("request", { handle: second.value.handle, path: "me" })).ok,
  ).toBe(true);
  await disposeHost();
  expect(accounts.size).toBe(0);
});

test("plugin disposal waits for a revocation already started by browser Peer disposal", async () => {
  await login("one");
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/logout")) {
      started.resolve();
      await release.promise;
    }
    return upstream(url, init);
  });
  const peerDisposal = ctx.get("connection").browserPeer.dispose();
  await started.promise;
  let finished = false;
  const hostDisposal = disposeHost().then(() => {
    finished = true;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const finishedBeforeRevocation = finished;
  release.resolve();
  await Promise.all([peerDisposal, hostDisposal]);
  expect(finishedBeforeRevocation).toBe(false);
  expect(accounts.size).toBe(0);
});

test("exhausting concurrent login slots refuses additional starts until sessions are released", async () => {
  const gate = Promise.withResolvers<void>();
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/login")) await gate.promise;
    return upstream(url, init);
  });
  const sessions = Array.from({ length: 32 }, (_, i) => login("fixture-" + i));
  await new Promise<void>((resolve) => setImmediate(resolve));
  const refused = await rpc("login", {
    username: "overflow",
    password: "fixture",
  });
  gate.resolve();
  const results = await Promise.all(sessions);
  expect(refused.error.code).toBe("RATE_LIMITED");
  expect(results.every((r) => r.ok)).toBe(true);
  await rpc("logout", { handle: results[0].value.handle });
  expect((await login("available")).ok).toBe(true);
});

test("the local handle expires across a host sleep even before its cleanup timer runs", async () => {
  const {
    value: { handle },
  } = await login("one");
  const now = Date.now();
  const clock = vi
    .spyOn(Date, "now")
    .mockReturnValue(now + 8 * 60 * 60 * 1000 + 1);
  try {
    expect((await rpc("request", { handle, path: "me" })).error.code).toBe(
      "UNAUTHENTICATED",
    );
    expect(calls.at(-1)?.path).toBe("logout");
  } finally {
    clock.mockRestore();
  }
});

test("a malformed configured port fails startup before any connection", () => {
  for (const workbenchPort of [0, 65536, -1, "4330", "4330/other", null]) {
    expect(() => host.apply(ctx, { workbenchPort })).toThrow(/workbenchPort/);
  }
  expect(calls).toHaveLength(0);
});

test("a legitimate login after 32 reloads recycles the same user's least recently used idle handle", async () => {
  const unrelated = (await login("other")).value.handle;
  const own = [];
  for (let i = 1; i < 32; i++) own.push((await login("frequent")).value.handle);
  await rpc("request", { handle: own[1], path: "me" });
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/personal/workspace")) {
      started.resolve();
      await release.promise;
    }
    return upstream(url, init);
  });
  const live = rpc("request", {
    handle: own[0],
    path: "personal/workspace",
    data: {},
  });
  await started.promise;
  try {
    const bad = await rpc("login", { username: "frequent", password: "wrong" });
    expect(bad.error.code).toBe("UNAUTHENTICATED");
    expect(calls.filter((r) => r.path === "logout")).toHaveLength(0);
    expect((await login("frequent")).ok).toBe(true);
    expect(accounts.size).toBe(32);
    expect(
      (await rpc("request", { handle: own[2], path: "me" })).error.code,
    ).toBe("UNAUTHENTICATED");
    for (const handle of [own[0], own[1], unrelated]) {
      expect((await rpc("request", { handle, path: "me" })).ok).toBe(true);
    }
  } finally {
    release.resolve();
    expect((await live).ok).toBe(true);
  }
});

test("all 32 handles busy leaves them live and revokes a new login that cannot be admitted", async () => {
  const handles: string[] = [];
  for (let i = 0; i < 32; i++) handles.push((await login("busy")).value.handle);
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let waiting = 0;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/personal/workspace")) {
      if (++waiting === 32) started.resolve();
      await release.promise;
    }
    return upstream(url, init);
  });
  const work = Promise.all(
    handles.map((handle) =>
      rpc("request", { handle, path: "personal/workspace", data: {} }),
    ),
  );
  await started.promise;
  try {
    const refused = await login("new");
    expect(refused.error.code).toBe("RATE_LIMITED");
    expect(calls.filter((r) => r.path === "logout")).toHaveLength(1);
    expect([...accounts.values()]).toEqual(Array(32).fill("busy"));
  } finally {
    release.resolve();
    expect((await work).every((result) => result.ok)).toBe(true);
  }
});
