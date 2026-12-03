import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseEnv } from "node:util";
import { loadProjectEnvironment } from "../packages/investigation/dist/config/environment.js";
import { managedCredentials } from "../packages/investigation/dist/provider/catalog.js";

/** Browser setup owns a separate credential reference; it cannot borrow an ambient API key. */
export async function installedEnvironment(
  root,
  file,
  catalog,
  ambient = process.env,
  useProjectFiles = true,
) {
  const ownKey = "INVESTIGATION_SETUP_API_KEY";
  const env = { ...ambient };
  const names = catalog.routes.map((r) => r.credentialEnv);
  if (useProjectFiles)
    await loadProjectEnvironment(
      root,
      env,
      names.filter((name) => name !== ownKey),
    );
  delete env[ownKey];
  if (names.includes(ownKey)) {
    let handle;
    try {
      handle = await open(
        join(dirname(file), "installer-credentials.env"),
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
      );
      const stat = await handle.stat();
      if (
        !stat.isFile() ||
        stat.size > 16384 ||
        (process.platform !== "win32" &&
          ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid()))
      )
        throw Error("请检查本机模型凭据文件权限。");
      const contents = parseEnv(await handle.readFile("utf8"));
      if (typeof contents[ownKey] !== "string" || !contents[ownKey].trim())
        throw Error("本机模型凭据没有配置。");
      env[ownKey] = contents[ownKey];
    } catch (error) {
      if (error.code !== "ENOENT")
        // eslint-disable-next-line preserve-caught-error -- credential parser diagnostics must stay private.
        throw Error("无法加载本机模型凭据，请检查文件及权限。");
    } finally {
      await handle?.close();
    }
  }
  return managedCredentials(catalog, env);
}
