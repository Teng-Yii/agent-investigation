import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { beforeAll, beforeEach, afterAll, test, expect } from "vitest";
import { Pool } from "pg";
import { zipSync, strToU8 } from "fflate";
import { SkillRegistry } from "../../packages/investigation/src/skills/registry";
import { parseSkillZip } from "../../packages/investigation/src/skills/import";
import { InvestigationService } from "../../packages/investigation/src/investigation/service";
import { MaterialStore } from "../../packages/investigation/src/materials/store";
const pool = new Pool({
  connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
});
const registry = new SkillRegistry(pool);
const doc =
  "---\nname: slow-sql\ndescription: Read supplied SQL evidence\nversion: 1\nrequiredTools: material_read, material_search\n---\nUse supplied plans only.";
const pack = (files: Record<string, string>) =>
  zipSync(
    Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)])),
  );
beforeAll(async () => {
  await applyAllMigrations(pool);
});
beforeEach(async () => {
  await pool.query("TRUNCATE materials,budget_accounts CASCADE");
  await pool.query("TRUNCATE skill_versions CASCADE");
});
afterAll(() => pool.end());
test.each(["../escape.md", "/absolute.md", "scripts/test.py", "nested.zip"])(
  "rejects unsafe entry %s",
  async (path) => {
    await expect(
      parseSkillZip(pack({ "SKILL.md": doc, [path]: "x" })),
    ).rejects.toThrow();
  },
);
test("rejects symlinks without extracting target", async () => {
  const zip = Buffer.from(pack({ "SKILL.md": doc, "link.md": "target" }));
  for (let i = 0; i < zip.length - 46; i++) {
    if (
      zip.readUInt32LE(i) === 0x02014b50 &&
      zip.subarray(i + 46, i + 53).toString() === "link.md"
    ) {
      zip.writeUInt32LE((0o120777 << 16) >>> 0, i + 38);
      break;
    }
  }
  await expect(parseSkillZip(zip)).rejects.toThrow();
});
test("streaming byte and file limits reject bombs and oversized texts", async () => {
  await expect(
    parseSkillZip(pack({ "SKILL.md": doc, "big.txt": "x".repeat(512001) })),
  ).rejects.toThrow();
  const files: Record<string, string> = { "SKILL.md": doc };
  for (let i = 0; i < 20; i++) files[i + ".txt"] = "x";
  await expect(parseSkillZip(pack(files))).rejects.toThrow();
  const large: Record<string, string> = { "SKILL.md": doc };
  for (let i = 0; i < 10; i++) large[i + ".txt"] = "x".repeat(500000);
  await expect(parseSkillZip(pack(large))).rejects.toThrow();
});
test("skill declaration cannot introduce a shell tool", async () => {
  await expect(
    parseSkillZip(
      pack({
        "SKILL.md": doc.replace("material_read, material_search", "shell"),
      }),
    ),
  ).rejects.toThrow();
});
test("disabled imports require explicit enable and investigation pins are immutable", async () => {
  const scope = {
    project: "fixture",
    environment: "test",
    version: "v42",
    timeStart: "2026-11-11T00:00:00Z",
    timeEnd: "2026-11-11T01:00:00Z",
    revision: 1,
  };
  const id = await new InvestigationService(
    pool,
    new MaterialStore(pool),
    async () => {
      throw Error("unused");
    },
  ).createInvestigation(scope, [], { currency: "CNY", units: 10000n });
  const first = await registry.importSkill(
    pack({ "SKILL.md": doc, "references/check.txt": "Read plan" }),
  );
  await expect(registry.pinSkill(id, first.id)).rejects.toThrow();
  await registry.enableSkill(first.id, first.hash);
  const pinned = await registry.pinSkill(id, first.id);
  const next = await registry.importSkill(
    pack({ "SKILL.md": doc + "\nNew instructions" }),
  );
  await registry.enableSkill(next.id, next.hash);
  await expect(registry.pinSkill(id, next.id)).rejects.toThrow();
  expect(await registry.loadSkill(pinned)).toContain("Use supplied plans");
  expect(await registry.loadSkill(pinned)).not.toContain("New instructions");
  await expect(registry.loadSkill(pinned, "missing.md")).rejects.toThrow();
  expect(await registry.loadSkill(pinned, "references/check.txt")).toBe(
    "Read plan",
  );
});
test("legal boundary text and normal directory entries load without filesystem extraction", async () => {
  const zip = pack({
    "SKILL.md": doc,
    "references/": "",
    "references/limit.txt": "x".repeat(512000),
  });
  const p = await parseSkillZip(zip);
  expect(p.files["references/limit.txt"]).toHaveLength(512000);
});
