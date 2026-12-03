import { request, type IncomingMessage, type ServerResponse } from "node:http";
import { TeamError } from "./errors.js";

/** URL prefix under which the team server exposes the investigation lab. */
export const LAB_PREFIX = "/lab";

/** True for /lab and everything below it. */
export function isLabPath(path: string): boolean {
  return path === LAB_PREFIX || path.startsWith(LAB_PREFIX + "/");
}

const FORWARDED_HEADERS = [
  "accept",
  "accept-language",
  "content-type",
  "content-length",
  "x-csrf-token",
  "sec-fetch-site",
  "sec-fetch-mode",
  "sec-fetch-dest",
];

/**
 * Forward an already-authorized request to the loopback lab process.
 * The lab keeps its own session and CSRF checks; this layer only rewrites
 * host/origin to the lab's loopback origin, forwards the lab session cookie
 * (never the team session), and scopes the lab cookie to /lab.
 */
export function forwardToLab(
  req: IncomingMessage,
  res: ServerResponse,
  labPort: number,
  path: string,
  search: string,
): Promise<void> {
  const labOrigin = `http://127.0.0.1:${labPort}`;
  const headers: Record<string, string> = { host: `127.0.0.1:${labPort}` };
  for (const name of FORWARDED_HEADERS) {
    const value = req.headers[name];
    if (typeof value === "string") headers[name] = value;
  }
  if (req.headers.origin) headers.origin = labOrigin;
  const labCookie =
    /(?:^|;\s*)(investigation_session=[a-f0-9]{64})(?:;|$)/.exec(
      req.headers.cookie ?? "",
    )?.[1];
  if (labCookie) headers.cookie = labCookie;
  const target = path.slice(LAB_PREFIX.length) || "/";
  return new Promise((resolve, reject) => {
    const upstream = request(
      {
        host: "127.0.0.1",
        port: labPort,
        method: req.method,
        path: target + search,
        headers,
      },
      (response) => {
        const out: Record<string, string | string[]> = {};
        for (const [name, value] of Object.entries(response.headers)) {
          if (value === undefined || name === "connection") continue;
          out[name] =
            name === "set-cookie"
              ? (value as string[]).map((c) =>
                  c.replace(/;\s*Path=\/(?=;|$)/i, `; Path=${LAB_PREFIX}`),
                )
              : value;
        }
        res.writeHead(response.statusCode ?? 502, out);
        response.pipe(res);
        response.on("end", resolve);
        response.on("error", reject);
      },
    );
    upstream.on("error", (error: NodeJS.ErrnoException) =>
      reject(
        error.code === "ECONNREFUSED"
          ? new TeamError("UNAVAILABLE", "调查实验室未启动")
          : error,
      ),
    );
    req.pipe(upstream);
  });
}
