import type { IncomingMessage, ServerResponse } from "node:http";

/** Default request body limit: room for 1 MB of materials plus JSON overhead. */
export const JSON_BODY_LIMIT_BYTES = 1_100_000;
export const json = (res: ServerResponse, value: unknown, status = 200) => {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(
    JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v)),
  );
};
export async function body(
  req: IncomingMessage,
  limit = JSON_BODY_LIMIT_BYTES,
) {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const b of req) {
    n += b.length;
    if (n > limit) throw Error("请求内容超过大小限制");
    chunks.push(b);
  }
  return Buffer.concat(chunks);
}
