import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { validatePriceSnapshot } from "../packages/investigation/dist/provider/deepseek-prices.js";
const args = process.argv.slice(2);
const option = (name) => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args[i + 1];
};
try {
  const input = option("--input"),
    output = option("--output");
  if (
    !input ||
    !output ||
    input.startsWith("--") ||
    output.startsWith("--") ||
    !args.includes("--confirm-reviewed")
  )
    throw Error(
      "Required: --input CANDIDATE.json --output REVIEWED.json --confirm-reviewed (confirm official CNY peak rates, model ceilings and capture time yourself)",
    );
  if (resolve(input) === resolve(output))
    throw Error(
      "Use a separate output path to preserve the unreviewed candidate",
    );
  let candidate;
  try {
    candidate = JSON.parse(await readFile(input, "utf8"));
  } catch {
    throw Error("Candidate is missing or invalid JSON");
  }
  const now = new Date();
  const snapshot = validatePriceSnapshot(
    {
      ...candidate,
      review: { method: "explicit-cli", confirmedAt: now.toISOString() },
    },
    now,
  );
  // No refresh, credential access, model calls or automatic human-review claim.
  // Refuse overwrite so the prior audit record stays available.
  await writeFile(output, JSON.stringify(snapshot, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  console.log(
    JSON.stringify({
      imported: true,
      version: snapshot.version,
      source: snapshot.source,
      capturedAt: snapshot.capturedAt,
      expiresAt: snapshot.expiresAt,
      review: snapshot.review,
    }),
  );
} catch (error) {
  console.error(
    error?.code === "EEXIST"
      ? "Output already exists; select a new snapshot filename"
      : error?.code
        ? "Could not write reviewed price snapshot"
        : error.message,
  );
  process.exitCode = 1;
}
