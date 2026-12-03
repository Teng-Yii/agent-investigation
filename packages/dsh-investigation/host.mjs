import { randomBytes } from "node:crypto";
import { isIPv4 } from "node:net";
import {
  Remote,
  RemoteError,
  TypertRemoteService,
} from "@deepseek-ai/dsh-typert-protocol";

export const inject = ["connection"];
const uuid = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
const incident = "incidents/" + uuid;
const run = incident + "/investigations/" + uuid;
const readPath = new RegExp("^(" + incident + "|" + run + ")$", "i");
const continuePath = new RegExp("^" + run + "/continue$", "i");
const sourcesPath = new RegExp(
  "^(projects/" + uuid + "/sources)(?:\\?environment=([^&#]*))?$",
  "i",
);
const basisPath = new RegExp(
  "^(personal/basis\\?projectId=" + uuid + ")&environment=([^&#]+)$",
  "i",
);
const writes = new Set([
  "personal/workspace",
  "personal/drafts",
  "personal/investigations",
]);
const sessionMs = 8 * 60 * 60 * 1000;
const sessionLimit = 32;
const fail = (code, message) => new RemoteError(code, message, {});
const invalid = () => fail("INVALID_INPUT", "调查请求不合法");
const expired = () => fail("UNAUTHENTICATED", "请重新登录调查工作台");
const unavailable = () => fail("UNAVAILABLE", "无法连接本机调查工作台");
const object = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

// Validate the entire relative route before constructing any upstream URL.
function route(path, data) {
  if (typeof path !== "string" || path.length > 2048 || /[\s\\#]/u.test(path))
    throw invalid();
  if (data !== undefined) {
    if (!object(data) || !(writes.has(path) || continuePath.test(path)))
      throw invalid();
    return { path };
  }
  if (path === "me" || readPath.test(path)) return { path };
  const sources = sourcesPath.exec(path);
  const basis = basisPath.exec(path);
  const match = sources ?? basis;
  if (!match) throw invalid();
  if (match[2] === undefined) return { path, sources: true };
  let environment;
  try {
    environment = decodeURIComponent(match[2].replaceAll("+", " "));
  } catch {
    throw invalid();
  }
  if (
    environment.length > 120 ||
    /\p{Cc}/u.test(environment) ||
    (basis && !environment.trim())
  )
    throw invalid();
  return {
    path:
      match[1] +
      (basis ? "&" : "?") +
      "environment=" +
      encodeURIComponent(environment),
    basis: Boolean(basis),
    sources: Boolean(sources),
  };
}

export function apply(ctx, config = {}) {
  const port = config.workbenchPort === undefined ? 4330 : config.workbenchPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw Error("workbenchPort 必须为 1 到 65535 之间的整数");
  const origin = "http://127.0.0.1:" + port;
  const browserPeer = ctx.connection.browserPeer;
  const sessions = new Map();
  const pendingSessions = new Set();
  let openingCount = 0;
  let closed = false;

  async function call(path, data, session, signal) {
    const write = data !== undefined;
    const headers = { accept: "application/json" };
    if (session) headers.cookie = session.cookie;
    let body;
    if (write) {
      headers.origin = origin;
      headers["content-type"] = "application/json";
      if (session) headers["x-csrf-token"] = session.csrf;
      body = JSON.stringify(data);
      if (Buffer.byteLength(body) > 1_100_000) throw invalid();
    }
    const timeout = AbortSignal.timeout(15000);
    let response, value;
    try {
      response = await fetch(origin + "/api/team/" + path, {
        method: write ? "POST" : "GET",
        headers,
        body,
        redirect: "error",
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      });
      value = await response.json();
    } catch {
      throw unavailable();
    }
    if (!response.ok) {
      const codes = {
        400: "INVALID_INPUT",
        401: "UNAUTHENTICATED",
        403: "FORBIDDEN",
        404: "NOT_FOUND",
        409: "CONFLICT",
        429: "RATE_LIMITED",
        503: "UNAVAILABLE",
      };
      const code =
        response.status === 409 && value?.code === "INVALID_STATE"
          ? "INVALID_STATE"
          : codes[response.status];
      if (!code) throw unavailable();
      throw fail(
        code,
        typeof value?.error === "string" ? value.error : "调查工作台拒绝了请求",
      );
    }
    return { headers: response.headers, value };
  }

  function caller(invocation) {
    const peer = invocation?.peer;
    if (
      !peer ||
      peer.id !== browserPeer.id ||
      peer.principal.kind !== "owner" ||
      peer.signal.aborted ||
      closed
    )
      throw fail("FORBIDDEN", "仅支持已登录的本机 DSH 界面");
    return peer;
  }

  function localCarrier() {
    const local = (host) =>
      host === "localhost" ||
      host === "::1" ||
      host === "[::1]" ||
      (isIPv4(host) && host.startsWith("127."));
    const web = ctx.get("webServer");
    const advertised = ctx.get("webApp")?.getAdvertisedUrl();
    // Native Desktop uses its own carrier. A hosted Web profile can also admit remote browser owners.
    return (
      ctx.connection.allowsRemoteAuthorities === false &&
      (!web || local(web.host)) &&
      (!advertised || local(new URL(advertised).hostname))
    );
  }

  function forget(handle) {
    const session = sessions.get(handle);
    if (session) {
      sessions.delete(handle);
      clearTimeout(session.timer);
      session.active.abort();
    }
    return session;
  }

  function trackSession(promise) {
    pendingSessions.add(promise);
    return promise.finally(() => pendingSessions.delete(promise));
  }

  function revoke(handle) {
    const session = forget(handle);
    return session
      ? trackSession(call("logout", {}, session))
      : Promise.resolve();
  }

  function sessionFor(input, peer) {
    const session = sessions.get(input?.handle);
    if (!session || session.peerId !== peer.id) throw expired();
    if (session.local && !localCarrier()) {
      void revoke(input.handle).catch(() => {});
      throw fail("FORBIDDEN", "仅支持本机个人调查会话");
    }
    if (session.expiresAt <= Date.now()) {
      void revoke(input.handle).catch(() => {});
      throw expired();
    }
    return session;
  }

  function oldestIdleHandle(actorId) {
    let oldest;
    for (const [handle, session] of sessions) {
      if (session.requests) continue;
      oldest ??= handle;
      if (session.actorId === actorId) return handle;
    }
    return oldest;
  }

  async function openSession(input, peer, signal, local) {
    if (local && (!object(input) || Object.keys(input).length)) throw invalid();
    if (
      !local &&
      (!object(input) ||
        typeof input.username !== "string" ||
        input.username.length > 80 ||
        typeof input.password !== "string" ||
        input.password.length > 256)
    )
      throw invalid();
    const { headers, value: mode } = await call(
      local ? "local-session" : "login",
      local
        ? {}
        : {
            username: input.username,
            password: input.password,
          },
    );
    if (local && mode?.localPersonal === false) return null;
    if (local && mode?.localPersonal !== true) throw unavailable();
    const name = local ? "team_personal_" + port : "team_session";
    const cookie = new RegExp("^" + name + "=[a-f0-9]{64}(?=;|$)").exec(
      headers.get("set-cookie") ?? "",
    )?.[0];
    if (!cookie) throw unavailable();
    const session = {
      cookie,
      local,
      peerId: peer.id,
      requests: 0,
      active: new AbortController(),
      expiresAt: Date.now() + sessionMs,
    };
    const { value } = await call("me", undefined, session);
    if (!/^[0-9a-f]{64}$/.test(value?.csrf ?? "")) throw unavailable();
    session.csrf = value.csrf;
    session.actorId = value?.user?.id;
    if (closed || peer.signal.aborted || signal.aborted) {
      await call("logout", {}, session);
      throw expired();
    }
    if (typeof session.actorId !== "string" || !session.actorId) {
      await call("logout", {}, session);
      throw unavailable();
    }
    if (sessions.size >= sessionLimit) {
      // Reloaded pages lose their handle. Reclaim an idle one only after the new login succeeds.
      const idle = oldestIdleHandle(session.actorId);
      if (!idle) {
        await call("logout", {}, session);
        throw fail("RATE_LIMITED", "工作台连接均在处理请求，请稍后重试");
      }
      void revoke(idle).catch(() => {});
    }
    const handle = randomBytes(32).toString("base64url");
    session.timer = setTimeout(() => {
      void revoke(handle).catch(() => {});
    }, sessionMs);
    session.timer.unref();
    sessions.set(handle, session);
    return { handle, origin };
  }

  async function admit(input, invocation, local) {
    const peer = caller(invocation);
    if (local && !localCarrier()) return null;
    if (openingCount >= sessionLimit)
      throw fail("RATE_LIMITED", "工作台连接过多，请稍后重试");
    openingCount++;
    try {
      return await trackSession(
        openSession(input, peer, invocation.signal, local),
      );
    } finally {
      openingCount--;
    }
  }

  async function close() {
    closed = true;
    await Promise.allSettled([
      ...pendingSessions,
      ...Array.from(sessions.keys(), revoke),
    ]);
  }
  browserPeer.signal.addEventListener("abort", close, { once: true });
  ctx.effect(() => () => {
    browserPeer.signal.removeEventListener("abort", close);
    return close();
  });

  class InvestigationWorkbench extends TypertRemoteService {
    constructor() {
      super(ctx, "investigationWorkbench");
      // Apply DSH's public method decorator from native ESM, without a TypeScript runtime.
      for (const name of ["connectLocal", "login", "request", "logout"]) {
        Remote(this[name], {
          kind: "method",
          name,
          addInitializer: (init) => init.call(this),
        });
      }
    }

    connectLocal(input) {
      return admit(input, this.ctx.invocation, true);
    }

    login(input) {
      return admit(input, this.ctx.invocation, false);
    }

    async request(input) {
      const invocation = this.ctx.invocation;
      const session = sessionFor(input, caller(invocation));
      const target = route(input.path, input.data);
      // Map iteration now orders handles from the least to the most recently used.
      sessions.delete(input.handle);
      sessions.set(input.handle, session);
      session.requests++;
      let value;
      try {
        ({ value } = await call(
          target.path,
          input.data,
          session,
          AbortSignal.any([invocation.signal, session.active.signal]),
        ));
      } catch (error) {
        if (error.code === "UNAUTHENTICATED") forget(input.handle);
        throw error;
      } finally {
        session.requests--;
      }
      if (target.path === "me") {
        const { user, modelMode, modelEnabled, labEnabled, localPersonal } =
          value;
        return { user, modelMode, modelEnabled, labEnabled, localPersonal };
      }
      if (target.sources)
        return value.map(({ config, ...metadata }) => metadata);
      if (target.basis)
        return value.map(
          ({ id, revision, projectId, environment, name, kind, enabled }) => ({
            id,
            revision,
            projectId,
            environment,
            name,
            kind,
            enabled,
          }),
        );
      return value;
    }

    async logout(input) {
      sessionFor(input, caller(this.ctx.invocation));
      await revoke(input.handle);
      return { ok: true };
    }
  }
  new InvestigationWorkbench();
}
