/** Safe diagnostics contain positions and grammar guidance, never model-supplied text. */
export class ReportJsonError extends Error {}
export class DuplicateJsonKeyError extends ReportJsonError {
  constructor() {
    super("Duplicate JSON object key");
  }
}
/** JSON.parse overwrites duplicate keys; reject them before returning any value. */
function rejectDuplicateKeys(json: string): void {
  const objects: (Set<string> | null)[] = [];
  for (let i = 0; i < json.length; i++) {
    const ch = json[i];
    if (ch === '"') {
      const start = i;
      for (i++; i < json.length; i++) {
        if (json[i] === "\\") {
          i++;
          continue;
        }
        if (json[i] === '"') break;
      }
      let next = i + 1;
      while (/\s/.test(json[next] ?? "") && next < json.length) next++;
      if (json[next] === ":") {
        const key = JSON.parse(json.slice(start, i + 1)) as string,
          keys = objects.at(-1);
        if (keys?.has(key)) throw new DuplicateJsonKeyError();
        keys?.add(key);
      }
    } else if (ch === "{") objects.push(new Set());
    else if (ch === "[") objects.push(null);
    else if (ch === "}" || ch === "]") objects.pop();
  }
}
/** Accept one complete JSON object, optionally wrapped in a single Markdown JSON fence.
 * Never extract a convenient object from surrounding prose; callers still validate the report.
 */
export function parseReportJson(text: string): unknown {
  const trimmed = text.trim();
  const fence = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  const json = fence ? fence[1] : trimmed;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const position = /at position (\d+)/.exec(message)?.[1];
    const hint = /Expected double-quoted property name/.test(message)
      ? "对象成员必须是双引号键:值；成员之间仅用逗号，不要另加{。"
      : "返回一个完整JSON对象；核对引号、逗号、括号配对，不附带说明。";
    throw new ReportJsonError(
      "JSON_SYNTAX position=" + (position ?? "unknown") + ": " + hint,
    );
  }
  rejectDuplicateKeys(json);
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Report JSON must be an object");
  return value;
}
