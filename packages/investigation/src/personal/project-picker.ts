import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";
import { TeamError } from "../team/errors.js";

const run = promisify(execFile);
export interface RepositoryDirectoryPicker {
  available(): Promise<boolean>;
  choose(signal: AbortSignal): Promise<string | null>;
}

export const macRepositoryDirectoryPicker: RepositoryDirectoryPicker = {
  async available() {
    if (process.platform !== "darwin" || !process.getuid) return false;
    try {
      if ((await stat("/dev/console")).uid !== process.getuid()) return false;
      const { stdout } = await run("/bin/launchctl", ["managername"], {
        timeout: 1000,
        maxBuffer: 256,
      });
      return stdout.trim() === "Aqua";
    } catch {
      return false;
    }
  },
  async choose(signal) {
    // The native picker receives no request data or filesystem starting path.
    const script = `activate
try
  return POSIX path of (choose folder with prompt "选择项目的 Git 仓库根目录")
on error number -128
  return ""
end try`;
    try {
      const { stdout } = await run("/usr/bin/osascript", ["-e", script], {
        signal,
        timeout: 120000,
        maxBuffer: 8192,
      });
      const path = stdout.replace(/\n$/, "");
      return path === "/" ? path : path.replace(/\/$/, "") || null;
    } catch {
      throw new TeamError(
        "UNAVAILABLE",
        "未能打开本机目录选择窗口，请手动输入仓库路径",
      );
    }
  },
};
