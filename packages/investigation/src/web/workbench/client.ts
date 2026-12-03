import { createJsonClient } from "../shared/request.js";
import type { UploadFile } from "./types.js";

// Relative so the lab works both at "/" and proxied under the team server's "/lab/".
const client = createJsonClient("api");
export const setCsrf = client.setCsrf;

/** Loopback workbench API; POST when a body is given. */
export function api<T = any>(
  path: string,
  body?: unknown,
  raw = false,
): Promise<T> {
  return client.request<T>(path, body, raw);
}

/** Combined size limit for one material upload. */
export const UPLOAD_LIMIT_BYTES = 1_000_000;
export const UPLOAD_ACCEPT = ".txt,.log,.diff,.md,.json,.sql";

/** Read selected files as text materials; diffs and SQL count as code. */
export async function readUploads(files: File[]): Promise<UploadFile[]> {
  if (files.reduce((n, f) => n + f.size, 0) > UPLOAD_LIMIT_BYTES)
    throw Error("本次上传总量限 1 MB");
  return Promise.all(
    files.map(async (f) => ({
      name: f.name,
      content: await f.text(),
      kind: /\.(diff|sql)$/.test(f.name) ? ("code" as const) : ("log" as const),
    })),
  );
}
