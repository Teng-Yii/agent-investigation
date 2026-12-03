import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

it("ships the Host and browser entry under the same installable DSH bundle", () => {
  const root = resolve("packages/dsh-investigation");
  const read = (path: string) => readFileSync(resolve(root, path), "utf8");
  const manifest = JSON.parse(read("package.json"));
  expect(read(manifest.dsh.bundle.patch)).toContain(manifest.name);
  expect(read(manifest.exports["."])).toBeTruthy();
  let registration: { id: string; factory: unknown } | undefined;
  runInNewContext(read(manifest.exports["./client"]), {
    window: {
      __ModuleLoader__: {
        load: (value: typeof registration) => {
          registration = value;
        },
      },
    },
  });
  expect(registration?.id).toEqual(manifest.name);
  expect(typeof registration?.factory).toBe("function");
});
