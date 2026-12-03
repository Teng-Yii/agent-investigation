/** Only the published book and its public examples are served. Installation files stay local. */
export function tutorialAsset(path: string) {
  if (!path.startsWith("/tutorial/")) return;
  const file = path.slice("/tutorial/".length) || "index.html";
  if (
    !/^(?:index\.html|README\.md|(?:0[1-7]-[a-z-]+|08-citation-review|09-budget-timeout|10-request-replay)\.(?:html|md)|book\.(?:css|js)|installer\.example\.json|assets\/[a-z0-9-]+\.(?:svg|png)|diagrams\/[a-z-]+\.mmd)$/.test(
      file,
    )
  )
    return;
  const types: Record<string, string> = {
    html: "text/html; charset=utf-8",
    md: "text/plain; charset=utf-8",
    mmd: "text/plain; charset=utf-8",
    css: "text/css",
    js: "text/javascript",
    json: "application/json",
    svg: "image/svg+xml",
    png: "image/png",
  };
  return { file, type: types[file.split(".").at(-1)!] };
}
