import { expect, test } from "vitest";
import { mkdtemp, rm, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installedEnvironment } from "../../scripts/installed-environment.mjs";

test("a setup-created route reads only its private local credential, never another ambient key", async () => {
  const root = await mkdtemp(join(tmpdir(), "first-model-key-"));
  const file = join(root, "installer-credentials.env");
  const reference = "INVESTIGATION_SETUP_API_KEY";
  const catalog = { routes: [{ credentialEnv: reference }] };
  try {
    expect(
      (
        await installedEnvironment(
          root,
          join(root, "models.json"),
          catalog,
          { [reference]: "wrong-ambient" },
          false,
        )
      )[reference],
    ).toBeUndefined();
    await writeFile(file, reference + "=synthetic-fixture-value\n", {
      mode: 0o600,
    });
    const env = await installedEnvironment(
      root,
      join(root, "models.json"),
      catalog,
      { [reference]: "wrong-ambient", OTHER_TOKEN: "unrelated" },
      false,
    );
    expect(env).toEqual({ [reference]: "synthetic-fixture-value" });
    if (process.platform !== "win32") {
      await chmod(file, 0o644);
      await expect(
        installedEnvironment(
          root,
          join(root, "models.json"),
          catalog,
          {},
          false,
        ),
      ).rejects.toThrow(/权限/);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
