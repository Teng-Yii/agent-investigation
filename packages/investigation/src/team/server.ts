import { createServer, type IncomingMessage } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { body, json } from "../web/http.js";
import { tutorialAsset } from "../web/tutorial.js";
import {
  catalogIsMissing,
  saveFirstModel,
  installerPresets,
} from "../provider/setup.js";
import { TeamAuth, csrfToken } from "./auth.js";
import { TeamError, uuid } from "./errors.js";
import { TeamRoutes } from "./routes.js";
import {
  macRepositoryDirectoryPicker,
  type RepositoryDirectoryPicker,
} from "../personal/project-picker.js";
import type { TeamRunner } from "./investigations.js";
import { LAB_PREFIX, forwardToLab, isLabPath } from "./lab-proxy.js";
const LOGIN_WINDOW_MS = 60_000;
const LOGIN_ATTEMPTS_PER_WINDOW = 30;
export async function startTeamWorkbench(
  pool: Pool,
  options: {
    port: number;
    root: string;
    runner?: TeamRunner;
    publicOrigin?: string;
    /** Trusted launcher path, supplied only on the first unconfigured managed start. */
    modelSetupPath?: string;
    localPersonal?: boolean;
    repositoryDirectoryPicker?: RepositoryDirectoryPicker;
    personalOwner?: string;
    modelMode?: "manual" | "demo" | "real";
    /** Loopback port of the investigation lab served under /lab (admins only). */
    labPort?: number;
  },
) {
  const localPersonal = options.localPersonal === true;
  const picker =
    options.repositoryDirectoryPicker ?? macRepositoryDirectoryPicker;
  let activePicker: AbortController | undefined;
  if (localPersonal && options.publicOrigin)
    throw Error("本机个人模式不能配置公开访问地址");
  // Local sessions can only be verified by this one process, even when a team server shares the database.
  const auth = new TeamAuth(pool, localPersonal ? randomUUID() : ""),
    routes = new TeamRoutes(
      pool,
      options.runner,
      options.modelMode ?? "manual",
    );
  let origin = options.publicOrigin ?? "",
    closing = false,
    loginWindow = 0,
    loginCount = 0;
  // Process-wide burst guard for this single local process. Durable brute-force
  // protection is per account in TeamAuth.login (database lockout after 5 failures).
  if (origin && !/^https:\/\/[^/]+$/.test(origin))
    throw new Error("Public origin must be an HTTPS origin");
  const cookieName = () =>
    localPersonal ? "team_personal_" + new URL(origin).port : "team_session";
  const cookie = (token: string) =>
    `${cookieName()}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${token ? 28800 : 0}${origin.startsWith("https:") ? "; Secure" : ""}`;
  const server = createServer(async (req, res) => {
    const requestId = randomUUID();
    res.setHeader("x-request-id", requestId);
    res.setHeader(
      "content-security-policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
    );
    try {
      if (closing) throw new TeamError("UNAVAILABLE", "服务正在停止");
      const localHost = `127.0.0.1:${(server.address() as { port: number }).port}`;
      if (localPersonal && !isDirectLocalRequest(req, localHost))
        throw new TeamError("FORBIDDEN", "仅允许直接从本机访问个人工作台");
      if (
        req.headers.host !== localHost &&
        req.headers.host !== new URL(origin).host
      )
        throw new TeamError("FORBIDDEN", "来源未授权");
      const publicPageNavigation =
        req.method === "GET" &&
        (req.url === "/" ||
          req.url === "/tutorial" ||
          !!tutorialAsset((req.url ?? "").split("?")[0])) &&
        req.headers["sec-fetch-mode"] === "navigate" &&
        req.headers["sec-fetch-dest"] === "document";
      if (
        (req.headers["sec-fetch-site"] === "cross-site" &&
          !publicPageNavigation) ||
        (req.headers.origin && req.headers.origin !== origin)
      )
        throw new TeamError("FORBIDDEN", "来源未授权");
      const url = new URL(req.url ?? "/", origin),
        path = url.pathname,
        method = req.method ?? "GET";
      if (method === "GET" && path === "/tutorial") {
        res.writeHead(302, { location: "/tutorial/" });
        res.end();
        return;
      }
      const tutorial = tutorialAsset(path);
      if (method === "GET" && tutorial) {
        let bytes: Buffer;
        try {
          bytes = await readFile(
            resolve(options.root, "docs/tutorial", tutorial.file),
          );
        } catch {
          throw new TeamError("NOT_FOUND", "教程资源不存在");
        }
        res.writeHead(200, {
          "content-type": tutorial.type,
          "x-content-type-options": "nosniff",
          "cache-control": "no-cache",
        });
        res.end(bytes);
        return;
      }
      if (path === "/health" && method === "GET") {
        await pool.query("SELECT 1");
        json(res, {
          ready: true,
          mode: "team",
          modelMode: options.modelMode ?? "manual",
        });
        return;
      }
      if (options.labPort && isLabPath(path)) {
        if (path === LAB_PREFIX) {
          res.writeHead(302, { location: LAB_PREFIX + "/" });
          res.end();
          return;
        }
        let user;
        try {
          user = await auth.authenticate(
            sessionToken(req.headers.cookie, cookieName()),
          );
        } catch (error) {
          // A signed-out browser opening the lab goes to the team login page.
          if (method === "GET" && path === LAB_PREFIX + "/") {
            res.writeHead(302, { location: "/" });
            res.end();
            return;
          }
          throw error;
        }
        if (!user.is_admin)
          throw new TeamError("FORBIDDEN", "仅管理员可以使用调查实验室");
        if (method !== "GET" && req.headers.origin !== origin)
          throw new TeamError("FORBIDDEN", "写入来源校验失败");
        await forwardToLab(req, res, options.labPort, path, url.search);
        return;
      }
      if (!path.startsWith("/api/")) {
        const assets: Record<string, [string, string]> = {
          "/": ["team.html", "text/html; charset=utf-8"],
          "/team.js": ["team.js", "text/javascript; charset=utf-8"],
          "/team.css": ["team.css", "text/css; charset=utf-8"],
        };
        const asset = assets[path];
        if (!asset || method !== "GET")
          throw new TeamError("NOT_FOUND", "页面不存在");
        res.writeHead(200, {
          "content-type": asset[1],
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        res.end(await readFile(resolve(options.root, "dist/web", asset[0])));
        return;
      }
      if (!path.startsWith("/api/team/"))
        throw new TeamError("NOT_FOUND", "接口不存在");
      const write = method === "POST";
      if (method !== "GET" && !write)
        throw new TeamError("NOT_FOUND", "接口不存在");
      if (write && req.headers.origin !== origin)
        throw new TeamError("FORBIDDEN", "写入来源校验失败");
      const token = sessionToken(req.headers.cookie, cookieName());
      if (path === "/api/team/local-session" && write) {
        if (localPersonal) {
          if (
            req.headers["sec-fetch-site"] &&
            req.headers["sec-fetch-site"] !== "same-origin"
          )
            throw new TeamError("FORBIDDEN", "本机工作台来源校验失败");
          const input = await parseBody(req);
          if (Object.keys(input).some((key) => key !== "expectedOwner"))
            throw new TeamError(
              "INVALID_INPUT",
              "本机身份由工作台启动配置指定",
            );
          const expected =
            input.expectedOwner === undefined
              ? undefined
              : uuid(input.expectedOwner);
          const session = await auth.localSession(
            options.personalOwner,
            token,
            expected,
          );
          if (session !== token) res.setHeader("set-cookie", cookie(session));
        }
        json(res, { localPersonal });
        return;
      }
      if (path === "/api/team/login" && write) {
        if (localPersonal)
          throw new TeamError("FORBIDDEN", "本机个人模式由工作台选择账号");
        if (Date.now() - loginWindow > LOGIN_WINDOW_MS) {
          loginWindow = Date.now();
          loginCount = 0;
        }
        if (++loginCount > LOGIN_ATTEMPTS_PER_WINDOW)
          throw new TeamError("RATE_LIMITED", "登录尝试频繁，请稍后重试");
        const data = await parseBody(req);
        const session = await auth.login(data.username, data.password);
        res.setHeader("set-cookie", cookie(session));
        json(res, { ok: true });
        return;
      }
      const user = await auth.authenticate(token).catch((error: unknown) => {
        if (
          localPersonal &&
          error instanceof TeamError &&
          error.code === "UNAUTHENTICATED"
        )
          res.setHeader("x-personal-session", "renew");
        throw error;
      });
      if (write && req.headers["x-csrf-token"] !== csrfToken(token)) {
        if (localPersonal) res.setHeader("x-personal-session", "renew");
        throw new TeamError("FORBIDDEN", "写入校验失败");
      }
      const setupPath =
        options.modelSetupPath &&
        routes.investigations.installation?.catalog === null
          ? options.modelSetupPath
          : undefined;
      const localInstaller = () =>
        user.is_admin &&
        !options.publicOrigin &&
        isDirectLocalRequest(req, localHost);
      const canPickDirectory = () =>
        localPersonal && localInstaller() && picker.available();
      if (path === "/api/team/personal/model-setup") {
        if (!setupPath)
          throw new TeamError("NOT_FOUND", "当前工作台未开放首次模型配置。");
        if (!localInstaller())
          throw new TeamError(
            "FORBIDDEN",
            "请由管理员直接在本机工作台配置模型。",
          );
        if (write) {
          if (
            req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !==
            "application/json"
          )
            throw new TeamError("INVALID_INPUT", "请使用 JSON 提交模型配置。");
          json(
            res,
            await saveFirstModel(pool, setupPath, await parseBody(req, 65536)),
          );
        } else {
          if (!(await catalogIsMissing(setupPath)))
            throw new TeamError("NOT_FOUND", "已有安装配置，请刷新页面。");
          json(res, { presets: installerPresets() });
        }
        return;
      }
      if (path === "/api/team/me" && method === "GET") {
        json(res, {
          user,
          csrf: csrfToken(token),
          localPersonal,
          ...((await canPickDirectory())
            ? { canPickRepositoryDirectory: true }
            : {}),
          modelEnabled: routes.investigations.enabled,
          modelMode: options.modelMode ?? "manual",
          labEnabled: Boolean(options.labPort) && user.is_admin,
          ...(setupPath &&
          localInstaller() &&
          (await catalogIsMissing(setupPath))
            ? { canSetupModel: true }
            : {}),
        });
        return;
      }
      if (path === "/api/team/logout" && write) {
        await auth.logout(token);
        res.setHeader("set-cookie", cookie(""));
        json(res, { ok: true });
        return;
      }
      const data = write ? await parseBody(req) : {};
      const requestAbort = new AbortController();
      res.once("close", () => {
        if (!res.writableEnded) requestAbort.abort();
      });
      if (write && path === "/api/team/personal/pick-repository-directory") {
        if (!(await canPickDirectory()))
          throw new TeamError(
            "FORBIDDEN",
            "请在本机个人工作台选择目录，或手动输入仓库地址",
          );
        if (Object.keys(data).length)
          throw new TeamError("INVALID_INPUT", "目录由本机选择窗口指定");
        if (activePicker)
          throw new TeamError("CONFLICT", "已有目录选择窗口等待操作");
        activePicker = requestAbort;
        try {
          json(res, { path: await picker.choose(requestAbort.signal) });
        } finally {
          activePicker = undefined;
        }
        return;
      }
      const result = await routes.handle(
        user.id,
        path.slice("/api/team/".length),
        method,
        data,
        url.searchParams,
        requestAbort.signal,
      );
      json(res, result ?? { ok: true });
    } catch (error) {
      const known = error instanceof TeamError;
      const status = known
        ? {
            INVALID_INPUT: 400,
            INVALID_STATE: 409,
            FORBIDDEN: 403,
            NOT_FOUND: 404,
            CONFLICT: 409,
            UNAUTHENTICATED: 401,
            UNAVAILABLE: 503,
            RATE_LIMITED: 429,
          }[error.code]
        : 500;
      // Never log request bodies, SQL parameters, provider messages, or credentials.
      if (!known)
        console.error(
          JSON.stringify({
            event: "team.request_failed",
            requestId,
            category: error instanceof Error ? error.name : "unknown",
          }),
        );
      if (!res.headersSent)
        json(
          res,
          {
            error: known
              ? error.message
              : "请求处理失败，请联系管理员并提供请求编号",
            code: known ? error.code : "INTERNAL",
            requestId,
          },
          status,
        );
      else res.end();
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  await new Promise<void>((ok, no) => {
    server.once("error", no);
    server.listen(options.port, "127.0.0.1", ok);
  });
  if (!origin)
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    server,
    origin,
    async close() {
      closing = true;
      activePicker?.abort();
      routes.sources.close();
      const stopped = new Promise<void>((ok, no) =>
        server.close((e) => (e ? no(e) : ok())),
      );
      await stopped;
      await routes.investigations.close();
    },
  };
}
async function parseBody(req: Parameters<typeof body>[0], limit?: number) {
  try {
    const parsed = JSON.parse((await body(req, limit)).toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw Error();
    return parsed;
  } catch {
    throw new TeamError("INVALID_INPUT", "请求内容不合法或超过大小限制");
  }
}

function isDirectLocalRequest(req: IncomingMessage, localHost: string) {
  return (
    req.socket.remoteAddress === "127.0.0.1" &&
    req.headers.host === localHost &&
    (!req.headers.origin || req.headers.origin === "http://" + localHost) &&
    !Object.keys(req.headers).some(
      (key) =>
        key === "forwarded" ||
        key.startsWith("x-forwarded-") ||
        key === "x-real-ip" ||
        key === "via" ||
        key === "cf-connecting-ip",
    )
  );
}

function sessionToken(cookie: string | undefined, name: string): string {
  return (
    new RegExp("(?:^|;\\s*)" + name + "=([a-f0-9]{64})(?:;|$)").exec(
      cookie ?? "",
    )?.[1] ?? ""
  );
}
