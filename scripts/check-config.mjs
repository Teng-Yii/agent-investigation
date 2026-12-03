import { resolve } from "node:path";
import { installedEnvironment } from "./installed-environment.mjs";
import { loadManagedCatalog } from "../packages/investigation/dist/provider/catalog.js";
import {
  InstalledModels,
  installationConfig,
} from "../packages/investigation/dist/provider/installed.js";
try {
  let catalog = null;
  const path = resolve(
    process.env.INVESTIGATION_MODELS_FILE || installationConfig,
  );
  try {
    catalog = await loadManagedCatalog(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const credentials = catalog
    ? await installedEnvironment(process.cwd(), path, catalog)
    : {};
  const models = new InstalledModels(catalog, {
    ...credentials,
    PATH: process.env.PATH,
  });
  const { modelCatalog: view } = await models.workspaceView(false);
  console.log(
    JSON.stringify(
      {
        configured: Boolean(catalog),
        defaultRoute: view.defaultId,
        routes: view.routes.map(
          ({ id, protocol, currency, available, reason }) => ({
            id,
            protocol,
            currency,
            available,
            reason,
          }),
        ),
        reason: view.reason,
      },
      null,
      2,
    ),
  );
} catch (error) {
  console.error(
    "配置检查失败：" +
      (error.message?.startsWith("模型配置无效")
        ? error.message
        : "请核对配置文件格式、路径及权限。"),
  );
  process.exitCode = 1;
}
