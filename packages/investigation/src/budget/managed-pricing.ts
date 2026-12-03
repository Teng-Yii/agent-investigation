import { createHash } from "node:crypto";
import { routeSelection, type ManagedRoute } from "../provider/catalog.js";
import {
  OFFICIAL_PRICE_SOURCE,
  cnyRateUnits,
} from "../provider/deepseek-prices.js";
import {
  estimateMaximum,
  type PriceManifest,
  type TokenRates,
} from "./pricing.js";

export type Rates = TokenRates;
const day = 24 * 3600000;
const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const plain = (html: string) =>
  html.replace(/<[^>]*>/g, "").replace(/(?:&nbsp;|&#160;|\s)+/g, "");
const domains: Record<ManagedRoute["vendor"], readonly string[]> = {
  deepseek: ["api-docs.deepseek.com"],
  openai: ["openai.com", "platform.openai.com", "developers.openai.com"],
  anthropic: [
    "www.anthropic.com",
    "anthropic.com",
    "docs.anthropic.com",
    "platform.claude.com",
    "claude.com",
    "code.claude.com",
  ],
  qwen: ["help.aliyun.com", "www.alibabacloud.com", "alibabacloud.com"],
  custom: [],
};

export function parseDeepseekPage(
  html: string,
  model: string,
): { peak: Rates; offPeak: Rates } {
  const schedule =
    "北京时间周一至周五（不含中国法定节假日）9:00-12:00、14:00-18:00为高峰时段";
  if (!plain(html).includes(schedule))
    throw Error("DeepSeek 官方时段规则已改变，请重新核对价格");
  for (const table of html.match(/<table\b[^>]*>[\s\S]*?<\/table>/gi) ?? []) {
    const rows = Array.from(
      table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi),
      (row) =>
        Array.from(
          row[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi),
          (cell) => plain(cell[1]),
        ),
    );
    const header = rows.find((r) => r[0] === "模型");
    if (!header) continue;
    const models = header
      .slice(1)
      .map((s) => s.replace(/\(\d+\)|（\d+）/g, ""));
    const index = models.indexOf(model);
    if (index < 0 || models.filter((id) => id === model).length !== 1) continue;
    const peak: Partial<Rates> = {},
      offPeak: Partial<Rates> = {};
    for (const [label, name] of [
      ["百万tokens输入（缓存命中）", "cacheReadRate"],
      ["百万tokens输入（缓存未命中）", "inputRate"],
      ["百万tokens输出", "outputRate"],
    ] as const) {
      const i = rows.findIndex((r) => r.includes(label));
      const low = rows[i],
        high = rows[i + 1];
      if (
        !low ||
        !high ||
        low.at(-models.length - 1) !== "空闲时段" ||
        high.at(-models.length - 1) !== "高峰时段"
      )
        throw Error("DeepSeek 官方价格表的计价类别或时段无法核实");
      const rate = (s: string) => {
        if (!/^\d+(\.\d+)?元$/.test(s))
          throw Error("DeepSeek 官方单价或币种无法核实");
        return cnyRateUnits(s.slice(0, -1));
      };
      peak[name] = rate(high[high.length - models.length + index]);
      offPeak[name] = rate(low[low.length - models.length + index]);
      if (BigInt(offPeak[name]!) > BigInt(peak[name]!))
        throw Error("DeepSeek 高峰上界无效");
    }
    return {
      peak: { ...peak, cacheWriteRate: peak.inputRate } as Rates,
      offPeak: { ...offPeak, cacheWriteRate: offPeak.inputRate } as Rates,
    };
  }
  throw Error("DeepSeek 官方价格表未列出所选模型");
}

function validOfficialUrl(vendor: ManagedRoute["vendor"], value: string): URL {
  if (vendor === "custom") throw Error("自定义网关使用安装者自己的有效价目表");
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !domains[vendor].includes(url.hostname)
  )
    throw Error("此路线须使用供应商官方计价来源");
  return url;
}
async function fetchPage(
  url: string,
  vendor: ManagedRoute["vendor"],
  fetcher: typeof fetch,
) {
  let target = validOfficialUrl(vendor, url);
  const signal = AbortSignal.timeout(10000);
  let response: Response;
  for (let redirects = 0; ; redirects++) {
    response = await fetcher(target.href, {
      redirect: "manual",
      credentials: "omit",
      signal,
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const next = response.headers.get("location");
    await response.body?.cancel();
    if (!next || redirects >= 3) throw Error("官方价格页重定向无效");
    target = validOfficialUrl(vendor, new URL(next, target).href);
  }
  if (!response.ok || !response.body) throw Error("无法核验官方价格页面");
  const reader = response.body.getReader();
  let length = 0;
  const parts: Buffer[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 8 * 1024 * 1024) throw Error("官方价格页超出读取上限");
      parts.push(Buffer.from(value));
    }
    return Buffer.concat(parts).toString("utf8");
  } finally {
    await reader.cancel();
  }
}

export async function reviewOfficialPrice(
  route: ManagedRoute,
  fetcher: typeof fetch = fetch,
  now = new Date(),
) {
  const source = validOfficialUrl(route.vendor, route.priceSource);
  if (!/pric(?:ing|e)|billing/i.test(source.pathname))
    throw Error("请提供所选供应商的具体价格页面");
  if (/replace-before-use|placeholder/i.test(route.priceVersion))
    throw Error("请先核对价目表并填写本次复核的价格版本");
  const page = await fetchPage(source.href, route.vendor, fetcher);
  if (!page.trim()) throw Error("官方价格页为空");
  if (route.vendor === "deepseek") {
    if (
      route.currency !== "CNY" ||
      source.href.replace(/\/$/, "") !==
        OFFICIAL_PRICE_SOURCE.replace(/\/$/, "")
    )
      throw Error("需要 DeepSeek 人民币价格表");
    parseDeepseekPage(page, route.model);
  }
  return {
    priceCheck: { url: source.href, sha256: digest(page) },
    priceCapturedAt: now.toISOString(),
    priceExpiresAt: new Date(now.getTime() + day).toISOString(),
  };
}
function declaredPrices(route: ManagedRoute): PriceManifest {
  return {
    billingBasis: "installer-fixed",
    environment: "real",
    unitScale: 6,
    currency: route.currency,
    version: route.priceVersion,
    source: route.priceSource,
    capturedAt: route.priceCapturedAt,
    models: {
      [routeSelection(route).provider + ":" + route.model]: route.price,
    },
  };
}

/** Use the same approved output cap and full worst-case token reservation at installation and at dispatch. */
export function managedRunCapacity(
  route: ManagedRoute,
  prices = declaredPrices(route),
) {
  const selection = routeSelection(route);
  const outputLimit = Math.min(route.price.maxOutputTokens, 4096);
  const maximumPerCall = estimateMaximum(
    {
      attemptId: "route-estimate",
      scope: { investigationId: "route-estimate" },
      kind: "investigation",
      selection,
      messages: [],
      maxOutputTokens: outputLimit,
    },
    prices,
  );
  return { selection, outputLimit, maximumPerCall };
}

export function createManagedPricing(fetcher: typeof fetch = fetch) {
  // Share refreshes between concurrent investigations. Do not reuse an unverified or expired snapshot.
  const pages = new Map<string, { expires: number; page: Promise<string> }>();
  function publicPage(
    url: string,
    vendor: ManagedRoute["vendor"],
    now: number,
  ) {
    for (const [key, item] of pages) if (item.expires <= now) pages.delete(key);
    let item = pages.get(url);
    if (!item) {
      const page = fetchPage(url, vendor, fetcher);
      item = { expires: now + day, page };
      pages.set(url, item);
      void page.catch(() => {
        if (pages.get(url)?.page === page) pages.delete(url);
      });
    }
    return item;
  }
  return async (
    route: ManagedRoute,
    now = Date.now(),
  ): Promise<PriceManifest> => {
    const k = "investigation-" + route.id + ":" + route.model;
    const captured = Date.parse(route.priceCapturedAt);
    if (!Number.isFinite(captured) || captured > now)
      throw Error("价格快照的生效时间无效");
    const fixed = declaredPrices(route);
    if (route.vendor === "custom") {
      if (route.priceExpiresAt && Date.parse(route.priceExpiresAt) <= now)
        throw Error("网关自定义价格已到期，请安装者更新");
      return { ...fixed, expiresAt: route.priceExpiresAt };
    }
    validOfficialUrl(route.vendor, route.priceSource);
    if (route.vendor === "deepseek") {
      if (route.price.inputTiers || route.price.cacheWrite1hRate)
        throw Error("DeepSeek 官方时段价格不使用自定义分档或缓存写入 TTL");
      if (
        route.currency !== "CNY" ||
        route.priceSource.replace(/\/$/, "") !==
          OFFICIAL_PRICE_SOURCE.replace(/\/$/, "")
      )
        throw Error("DeepSeek 时段价格必须使用官方人民币价格表");
      const { page, expires } = publicPage(
        OFFICIAL_PRICE_SOURCE,
        route.vendor,
        now,
      );
      const price = parseDeepseekPage(await page, route.model);
      return {
        ...fixed,
        billingBasis: "deepseek-time-of-use",
        source: OFFICIAL_PRICE_SOURCE,
        version: "deepseek-" + digest(JSON.stringify(price)).slice(0, 16),
        capturedAt: new Date(expires - day).toISOString(),
        expiresAt: new Date(expires).toISOString(),
        models: { [k]: { ...route.price, ...price.peak } },
        offPeakModels: { [k]: { ...route.price, ...price.offPeak } },
      };
    }
    if (route.priceCheck) {
      const checkUrl = new URL(route.priceCheck.url);
      if (
        checkUrl.protocol !== "https:" ||
        !domains[route.vendor].includes(checkUrl.hostname) ||
        route.priceCheck.url.replace(/\/$/, "") !==
          route.priceSource.replace(/\/$/, "")
      )
        throw Error("价格核验地址必须是同一官方计价页面");
      const { page, expires } = publicPage(checkUrl.href, route.vendor, now);
      if (digest(await page) !== route.priceCheck.sha256)
        throw Error("官方价格页已更新，请安装者复核单价和快照指纹");
      return {
        ...fixed,
        capturedAt: new Date(expires - day).toISOString(),
        expiresAt: new Date(expires).toISOString(),
      };
    }
    const expires = Math.min(
      captured + day,
      route.priceExpiresAt ? Date.parse(route.priceExpiresAt) : Infinity,
    );
    if (expires <= now)
      throw Error("官方定价核验已过期，请安装者更新价格或设置官方页面核验指纹");
    return { ...fixed, expiresAt: new Date(expires).toISOString() };
  };
}
export const managedPricing = createManagedPricing();
