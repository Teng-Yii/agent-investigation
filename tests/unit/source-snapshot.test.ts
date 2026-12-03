import { expect, test } from "vitest";
import { formatEvidenceSnapshot } from "../../packages/investigation/src/sources/snapshot";

const source = {
  id: "source",
  name: "示例",
  config: {
    kind: "mcp" as const,
    url: "http://localhost",
    allowedTools: ["example"],
  },
};
const options = {
  collectedAt: "2026-11-20T00:00:00.000Z",
  maxBytes: 64000,
  secrets: [],
};

test.each([
  {
    label: "keeps the request when only adapter metadata exceeds the limit",
    query: "x",
    omitRequest: false,
  },
  {
    label: "omits the request too when metadata still exceeds the limit",
    query: "界".repeat(6000),
    omitRequest: true,
  },
])("$label", ({ query, omitRequest }) => {
  const request = {
    kind: "mcp" as const,
    tool: "example",
    arguments: { query },
  };
  const snapshot = formatEvidenceSnapshot(
    source,
    request,
    {
      text: "保留的证据行",
      truncated: false,
      metadata: { note: "界".repeat(6000) },
    },
    options,
  );
  const metadata = JSON.parse(snapshot.metadataJson);
  expect(metadata.details).toEqual({ omitted: true });
  expect(metadata.request).toEqual(omitRequest ? { omitted: true } : request);
  expect(metadata.truncated).toBe(true);
  expect(snapshot.truncated).toBe(true);
  expect(snapshot.content.split("\n")[1]).toBe(
    "来源与查询：" + snapshot.metadataJson,
  );
  expect(snapshot.content.split("\n")[4]).toBe("保留的证据行");
});
