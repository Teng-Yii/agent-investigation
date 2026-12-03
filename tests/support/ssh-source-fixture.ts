import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, writeFile, rm, realpath } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
const exec = promisify(execFile);

export async function localSshFixture() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "ssh-source-")));
  let server: ReturnType<typeof spawn> | undefined;
  const close = async () => {
    if (server && server.exitCode === null && server.signalCode === null) {
      const closed = new Promise<void>((resolve) =>
        server!.once("close", () => resolve()),
      );
      server.kill("SIGTERM");
      await closed;
    }
    await rm(dir, { recursive: true, force: true });
  };
  try {
    await exec("ssh-keygen", [
      "-q",
      "-t",
      "ed25519",
      "-N",
      "",
      "-f",
      join(dir, "host"),
    ]);
    await exec("ssh-keygen", [
      "-q",
      "-t",
      "ed25519",
      "-N",
      "",
      "-f",
      join(dir, "client"),
    ]);
    const probe = createServer();
    await new Promise<void>((resolve, reject) => {
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", resolve);
    });
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    await writeFile(
      join(dir, "authorized_keys"),
      await readFile(join(dir, "client.pub")),
      { mode: 0o600 },
    );
    const hostPublic = (await readFile(join(dir, "host.pub"), "utf8"))
      .split(" ")
      .slice(0, 2)
      .join(" ");
    await writeFile(
      join(dir, "known_hosts"),
      `[127.0.0.1]:${port} ${hostPublic}\n`,
    );
    await writeFile(
      join(dir, "sshd_config"),
      [
        `Port ${port}`,
        "ListenAddress 127.0.0.1",
        `HostKey ${join(dir, "host")}`,
        `PidFile ${join(dir, "pid")}`,
        `AuthorizedKeysFile ${join(dir, "authorized_keys")}`,
        "StrictModes no",
        "PasswordAuthentication no",
        "KbdInteractiveAuthentication no",
        "UsePAM no",
        "PermitRootLogin no",
        "AllowTcpForwarding local",
        "X11Forwarding no",
        "AllowAgentForwarding no",
        `AllowUsers ${userInfo().username}`,
        "LogLevel ERROR",
      ].join("\n"),
    );
    await writeFile(
      join(dir, "config"),
      [
        "Host source-fixture",
        "  HostName 127.0.0.1",
        `  Port ${port}`,
        `  User ${userInfo().username}`,
        `  IdentityFile ${join(dir, "client")}`,
        `  UserKnownHostsFile ${join(dir, "known_hosts")}`,
      ].join("\n"),
      { mode: 0o600 },
    );
    server = spawn(
      "/usr/sbin/sshd",
      ["-D", "-e", "-f", join(dir, "sshd_config")],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    let error = "";
    server.stderr?.on("data", (data) => {
      error += data.toString();
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    if (server.exitCode !== null)
      throw new Error(`Local sshd failed: ${error}`);
    await exec("ssh", [
      "-F",
      join(dir, "config"),
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=yes",
      "source-fixture",
      "true",
    ]);
    return {
      dir,
      ssh: { alias: "source-fixture", configFile: join(dir, "config") },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Records presence only; never serializes the fixture credential values. */
export async function sshEnvironmentProbe(
  directory: string,
  agentOnly = false,
) {
  const bin = await mkdtemp(join(directory, "environment-probe-"));
  const observation = join(bin, "environment.txt");
  await writeFile(
    join(bin, "ssh"),
    `#!/bin/sh
model=absent
source=absent
database=absent
[ "\${DEEPSEEK_API_KEY+x}" = x ] && model=present
[ "\${INVESTIGATION_SOURCE_SECRET_OTHER+x}" = x ] && source=present
[ "\${INVESTIGATION_SOURCE_SECRET_FIXTURE_PASSWORD+x}" = x ] && database=present
printf '%s %s %s\\n' "$model" "$source" "$database" > '${observation.replaceAll("'", "'\\''")}'
exec /usr/bin/ssh ${agentOnly ? "-o IdentityFile=none " : ""}"$@"
`,
    { mode: 0o700 },
  );
  return { bin, observation };
}
