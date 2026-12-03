import { build } from "esbuild";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const directory = resolve("packages/dsh-investigation");
const manifest = JSON.parse(
  await readFile(resolve(directory, "package.json"), "utf8"),
);
// DSH supplies its own React renderer and loads plugins through its module registry.
await build({
  entryPoints: [resolve(directory, "src/client.jsx")],
  outfile: resolve(directory, manifest.exports["./client"]),
  bundle: true,
  format: "cjs",
  platform: "browser",
  jsx: "automatic",
  external: ["react", "react/jsx-runtime"],
  banner: {
    js: `window.__ModuleLoader__.load({id:${JSON.stringify(manifest.name)},factory(require){const module={exports:{}};const exports=module.exports;`,
  },
  footer: { js: "return module.exports;}});" },
});
await mkdir("dist", { recursive: true });
// A checkout can boot the official Web profile without installing into a user's profile.
await writeFile(
  "dist/dsh-workbench.patch.yml",
  JSON.stringify([
    {
      insert: [
        {
          id: "investigation-workbench-client",
          name: resolve(directory, manifest.exports["."]),
        },
      ],
    },
  ]),
);
