import { open, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { createHash } from "node:crypto";
export function restorePageArgs(args: Record<string, unknown>) {
  const offset = args.offset ?? 0,
    maxChars = args.maxChars ?? 8000;
  if (
    !Number.isSafeInteger(offset) ||
    Number(offset) < 0 ||
    !Number.isSafeInteger(maxChars) ||
    Number(maxChars) < 1 ||
    Number(maxChars) > 12000
  )
    throw Error("Invalid restore page bounds");
  if (
    Number(offset) > 0 &&
    (typeof args.expectedHash !== "string" ||
      !/^[a-f0-9]{64}$/.test(args.expectedHash))
  )
    throw Error("Continuation requires expectedHash from the previous page");
  return {
    offset: Number(offset),
    maxChars: Number(maxChars),
    expectedHash: args.expectedHash,
  };
}
/** Only consume the upstream-generated, current-call temporary text receipt.
 * No caller file paths, arbitrary read tool, symlinks or unbounded output. */
export async function restoreFilePage(
  result: string,
  args: Record<string, unknown>,
  startedAt: number,
): Promise<string> {
  const page = restorePageArgs(args);
  const m = result.match(
    /^\[Block (b\d+) content[^\n]*\]\nContent \((\d+) chars\) written to: ([^\n]+)\nUse the read tool to access it\.$/,
  );
  if (!m || m[1] !== args.blockId) throw Error("Unrecognized restore receipt");
  const file = resolve(m[3]);
  const name = basename(file);
  const match = name.match(new RegExp(`^acp-decompress-${m[1]}-(\\d+)\\.txt$`));
  if (
    !match ||
    Number(match[1]) < startedAt - 1000 ||
    Number(match[1]) > Date.now() + 1000
  )
    throw Error("Restore receipt is not from this call");
  const maxBytes = 4 * 1024 * 1024;
  if (Number(m[2]) > maxBytes)
    throw Error("Restore block exceeds bounded adapter capacity");
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    if ((await realpath(dirname(file))) !== (await realpath(tmpdir())))
      throw Error("path");
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o077) !== 0 ||
      stat.size > maxBytes ||
      stat.mtimeMs < startedAt - 1000
    )
      throw Error("metadata");
    const data = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(data, 0, data.length, 0);
    if (bytesRead !== stat.size) throw Error("changed");
    const body = data.subarray(0, bytesRead).toString("utf8");
    if (body.length !== Number(m[2])) throw Error("length");
    const sha256 = createHash("sha256").update(body).digest("hex");
    if (page.expectedHash !== undefined && page.expectedHash !== sha256)
      throw Error("hash");
    if (page.offset >= body.length) throw Error("offset");
    let end = Math.min(body.length, page.offset + page.maxChars);
    if (end < body.length && /[\uD800-\uDBFF]/.test(body[end - 1])) end--;
    if (end === page.offset)
      throw Error("page too small for Unicode character");
    return JSON.stringify({
      blockId: m[1],
      source: "compressed-history",
      full: args.full === true,
      totalChars: body.length,
      offset: page.offset,
      endOffset: end,
      nextOffset: end < body.length ? end : null,
      complete: end === body.length,
      sha256,
      offsetUnit: "UTF-16 code units",
      content: body.slice(page.offset, end),
    });
  } catch {
    throw Error(
      "Restore receipt failed bounded file, integrity or page validation",
    );
  } finally {
    await handle?.close();
  }
}
