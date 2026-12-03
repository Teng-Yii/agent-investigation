import { spawn } from "node:child_process";
import { once } from "node:events";
import { watchFile, unwatchFile } from "node:fs";
import { loadManagedCatalog } from "../packages/investigation/dist/provider/catalog.js";

/** Only the first configuration transitions a credential-free workbench to an installed one. */
export async function runThroughFirstSetup(entry, args, catalogPath) {
  let child,
    stopping = false,
    reload = false,
    checking = false;
  const stop = () => {
    stopping = true;
    child?.kill("SIGTERM");
  };
  const check = async (stat) => {
    if (!stat.isFile() || stopping || reload || checking) return;
    checking = true;
    try {
      // A manually edited partial file must not interrupt the running workspace.
      await loadManagedCatalog(catalogPath);
      if (!stopping) {
        reload = true;
        child?.kill("SIGTERM");
      }
    } catch {
      /* The setup form publishes a validated file using an atomic write. */
    } finally {
      checking = false;
    }
  };
  const run = async (extra) => {
    child = spawn(
      process.execPath,
      [entry, ...args, "--setup-worker", ...extra],
      { stdio: "inherit" },
    );
    const [code, signal] = await once(child, "exit");
    child = undefined;
    return code ?? (stopping && signal ? 0 : 1);
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    const first = run([]);
    watchFile(catalogPath, { interval: 800 }, check);
    const code = await first;
    unwatchFile(catalogPath, check);
    if (reload && !stopping && code === 0)
      return await run(["--resume-workspace"]);
    return code;
  } finally {
    unwatchFile(catalogPath, check);
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
  }
}
