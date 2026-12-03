import { build } from "esbuild";
import { mkdir, writeFile } from "node:fs/promises";
await mkdir("dist/web", { recursive: true });
await build({
  entryPoints: ["packages/investigation/src/web/investigation-view.tsx"],
  bundle: true,
  format: "esm",
  outfile: "dist/web/app.js",
  minify: false,
  jsx: "automatic",
});
await writeFile(
  "dist/web/index.html",
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>调查台 · Agent Investigation</title><link rel="stylesheet" href="app.css"></head><body><div id="root"></div><script type="module" src="app.js"></script></body></html>',
);
await build({
  entryPoints: ["packages/investigation/src/web/personal-view.tsx"],
  bundle: true,
  format: "esm",
  outfile: "dist/web/team.js",
  minify: false,
  jsx: "automatic",
});
await writeFile(
  "dist/web/team.html",
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>个人调查 · Agent Investigation</title><link rel="stylesheet" href="/team.css"></head><body><div id="root"></div><script type="module" src="/team.js"></script></body></html>',
);

await import("./build-tutorial.mjs");
