import { readFile, realpath } from "node:fs/promises";
import { withFileLock, writeFileAtomic } from "@deepseek-ai/dsh-atomic-write";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseManagedCatalog } from "../packages/investigation/dist/provider/catalog.js";
import { reviewOfficialPrice } from "../packages/investigation/dist/budget/managed-pricing.js";

export async function reviewModelPriceFile(path, routeId, fetcher = fetch) {
  const target = await realpath(path);
  return withFileLock(
    target,
    async () => {
      const original = await readFile(target, "utf8");
      const data = JSON.parse(original);
      const route = parseManagedCatalog(data).routes.find(
        (r) => r.id === routeId,
      );
      if (!route) throw Error("模型路线不存在");
      const metadata = await reviewOfficialPrice(route, fetcher);
      Object.assign(
        data.routes.find((r) => r.id === route.id),
        metadata,
      );
      parseManagedCatalog(data);
      if ((await readFile(target, "utf8")) !== original)
        throw Error("价格复核期间配置发生变化，请重新核对");
      await writeFileAtomic(target, JSON.stringify(data, null, 2) + "\n", {
        mode: 0o600,
      });
      return {
        route: route.id,
        version: route.priceVersion,
        source: metadata.priceCheck.url,
        capturedAt: metadata.priceCapturedAt,
      };
    },
    { waitMs: 20000 },
  );
}
async function cli() {
  const args = process.argv.slice(2);
  let route,
    file,
    confirmed = false;
  for (let i = 0; i < args.length; i++) {
    if (
      args[i] === "--route" &&
      !route &&
      /^[a-z][a-z0-9-]{0,47}$/.test(args[i + 1] ?? "")
    )
      route = args[++i];
    else if (
      args[i] === "--file" &&
      !file &&
      args[i + 1] &&
      !args[i + 1].startsWith("--")
    )
      file = args[++i];
    else if (args[i] === "--confirm-reviewed" && !confirmed) confirmed = true;
    else
      throw Error(
        "用法：npm run models:review-price -- --route <id> [--file models.json] --confirm-reviewed",
      );
  }
  if (!route || !confirmed)
    throw Error(
      "请先按模型、区域、分档和币种核对官方价格，再指定 --route 与 --confirm-reviewed",
    );
  return reviewModelPriceFile(
    resolve(
      file ?? process.env.INVESTIGATION_MODELS_FILE ?? ".runtime/models.json",
    ),
    route,
  );
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    console.log(JSON.stringify(await cli()));
  } catch (error) {
    console.error(
      error instanceof Error && !(error instanceof SyntaxError)
        ? error.message
        : "模型配置文件格式错误",
    );
    process.exitCode = 1;
  }
}
