import { fromBuffer, type Entry } from "yauzl";
import { createHash } from "node:crypto";
import { redact } from "../materials/store.js";
export interface SkillPackage {
  name: string;
  description: string;
  version: string;
  requiredTools: string[];
  hash: string;
  files: Record<string, string>;
}
/** Archive limits: compressed and total uncompressed size, per-file size, entries and text files. */
export const SKILL_MAX_TOTAL_BYTES = 5_000_000;
const MAX_FILE_BYTES = 512_000;
const MAX_ENTRIES = 80;
const MAX_FILES = 20;
const allowed = new Set([
  "material_list",
  "material_search",
  "material_read",
  "memory_search",
  "memory_read",
]);
export async function parseSkillZip(bytes: Uint8Array): Promise<SkillPackage> {
  if (bytes.byteLength > SKILL_MAX_TOTAL_BYTES)
    throw Error("Compressed package exceeds 5 MB");
  const files = await new Promise<Record<string, string>>((resolve, reject) =>
    fromBuffer(
      Buffer.from(bytes),
      { lazyEntries: true, strictFileNames: true, validateEntrySizes: true },
      (error, zip) => {
        if (error || !zip) {
          reject(Error("Invalid ZIP"));
          return;
        }
        const result: Record<string, string> = Object.create(null);
        let count = 0,
          entries = 0,
          total = 0,
          failed = false;
        const fail = () => {
          if (!failed) {
            failed = true;
            zip.close();
            reject(Error("Unsafe or oversized Skill ZIP"));
          }
        };
        zip.on("error", fail);
        zip.on("end", () => {
          if (!failed) resolve(result);
        });
        zip.on("entry", (entry: Entry) => {
          if (failed) return;
          const path = entry.fileName,
            mode = (entry.externalFileAttributes >>> 16) & 0o170000;
          if (path.endsWith("/")) {
            const dir = path.slice(0, -1);
            if (
              ++entries > MAX_ENTRIES ||
              mode === 0o120000 ||
              entry.uncompressedSize !== 0 ||
              !dir ||
              dir.startsWith("/") ||
              !/^[a-zA-Z0-9_.\-/]+$/.test(dir) ||
              dir.split("/").some((p) => p === ".." || p === "." || p === "")
            )
              return fail();
            zip.readEntry();
            return;
          }
          if (
            ++entries > MAX_ENTRIES ||
            ++count > MAX_FILES ||
            entry.uncompressedSize > MAX_FILE_BYTES ||
            total + entry.uncompressedSize > SKILL_MAX_TOTAL_BYTES ||
            entry.isEncrypted() ||
            mode === 0o120000 ||
            !/^[a-zA-Z0-9_.\-/]+$/.test(path) ||
            path.startsWith("/") ||
            path.split("/").some((p) => p === ".." || p === "." || p === "") ||
            Object.hasOwn(result, path) ||
            !/\.(md|txt|json)$/.test(path)
          )
            return fail();
          zip.openReadStream(entry, (err, stream) => {
            if (err || !stream) return fail();
            const chunks: Buffer[] = [];
            let size = 0;
            stream.on("data", (chunk: Buffer) => {
              size += chunk.length;
              total += chunk.length;
              if (size > MAX_FILE_BYTES || total > SKILL_MAX_TOTAL_BYTES) {
                stream.destroy();
                fail();
              } else chunks.push(chunk);
            });
            stream.on("error", fail);
            stream.on("end", () => {
              if (failed) return;
              try {
                const text = new TextDecoder("utf-8", { fatal: true }).decode(
                  Buffer.concat(chunks),
                );
                if (text.includes("\0")) return fail();
                result[path] = redact(text);
                zip.readEntry();
              } catch {
                fail();
              }
            });
          });
        });
        zip.readEntry();
      },
    ),
  );
  const main = files["SKILL.md"];
  if (!main || main.length > 20000)
    throw Error("Root SKILL.md required, at most 20000 characters");
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(main);
  if (!match) throw Error("Skill metadata required");
  const meta: Record<string, string> = Object.create(null);
  for (const line of match[1].split(/\r?\n/)) {
    const pair = /^([A-Za-z]+):\s*(.*?)\s*$/.exec(line);
    if (!pair || Object.hasOwn(meta, pair[1]))
      throw Error("Unsupported Skill metadata");
    meta[pair[1]] = pair[2];
  }
  if (
    !/^[a-z0-9][a-z0-9-]{0,63}$/.test(meta.name ?? "") ||
    !meta.description ||
    meta.description.length > 300 ||
    !meta.version ||
    meta.version.length > 64
  )
    throw Error("Invalid Skill identity");
  const requiredTools = (meta.requiredTools ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (requiredTools.some((t) => !allowed.has(t)))
    throw Error("Skill requires unavailable capability");
  const sorted = Object.fromEntries(
    Object.entries(files).sort(([a], [b]) => a.localeCompare(b)),
  );
  const hash = createHash("sha256")
    .update(JSON.stringify(sorted))
    .digest("hex");
  return {
    name: meta.name,
    description: meta.description,
    version: meta.version,
    requiredTools,
    hash,
    files: sorted,
  };
}
