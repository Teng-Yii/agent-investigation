/** Replace selected JSON spans without re-encoding numeric tokens or whitespace. */
export function redactJsonText(
  text: string,
  sensitive: (key: string) => boolean,
  transformString: (text: string) => string,
  transformScalar: (text: string) => string = (text) => text,
): string | undefined {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
  try {
    JSON.parse(text);
  } catch {
    return undefined;
  }
  // Parsing above validates syntax only. Never stringify the parsed numeric values.
  const token =
    /"(?:\\[\s\S]|[^"\\])*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[{}[\],:]/g;
  const tokens = [...text.matchAll(token)].map((m) => ({
    raw: m[0],
    start: m.index,
    end: m.index + m[0].length,
  }));
  const replacements: { start: number; end: number; text: string }[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const item = tokens[i];
    if (item.raw.startsWith('"')) {
      const value = JSON.parse(item.raw) as string;
      const key = tokens[i + 1]?.raw === ":";
      if (key && sensitive(value)) {
        const from = i + 2;
        let to = from;
        if (tokens[from].raw === "{" || tokens[from].raw === "[") {
          let depth = 1;
          while (depth && ++to < tokens.length) {
            if (["{", "["].includes(tokens[to].raw)) depth++;
            else if (["}", "]"].includes(tokens[to].raw)) depth--;
          }
        }
        const start = tokens[from].start,
          end = tokens[to].end;
        const newlines = (text.slice(start, end).match(/\n/g) ?? []).length;
        replacements.push({
          start,
          end,
          text: '"[REDACTED]"' + "\n".repeat(newlines),
        });
        i = to;
        continue;
      }
      const safe = transformString(value);
      if (safe !== value)
        replacements.push({
          start: item.start,
          end: item.end,
          text: JSON.stringify(safe),
        });
    } else if (!/[{}[\],:]/.test(item.raw)) {
      const safe = transformScalar(item.raw);
      if (safe !== item.raw)
        replacements.push({
          start: item.start,
          end: item.end,
          text: JSON.stringify(safe),
        });
    }
  }
  let result = "",
    cursor = 0;
  for (const replacement of replacements) {
    result += text.slice(cursor, replacement.start) + replacement.text;
    cursor = replacement.end;
  }
  return result + text.slice(cursor);
}
