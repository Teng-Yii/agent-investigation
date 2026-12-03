import { expect, test } from "vitest";
import { sshEnvironment } from "../../packages/investigation/src/sources/ssh";

test("SSH receives only connection environment and no application credentials", () => {
  expect(
    sshEnvironment({
      PATH: "/usr/bin:/bin",
      HOME: "/controlled-home",
      SSH_AUTH_SOCK: "/tmp/controlled-agent.sock",
      DEEPSEEK_API_KEY: "fixture-model-key",
      INVESTIGATION_SOURCE_SECRET_DB: "fixture-database-key",
      INVESTIGATION_SOURCE_SECRET_OTHER: "fixture-other-key",
      NODE_OPTIONS: "fixture-node-options",
      USER: "unnecessary-user",
    }),
  ).toEqual({
    PATH: "/usr/bin:/bin",
    HOME: "/controlled-home",
    SSH_AUTH_SOCK: "/tmp/controlled-agent.sock",
  });
});
test.each([
  "relative-agent.sock",
  "/tmp/agent\n.sock",
  "/tmp/agent\u0000.sock",
  "/tmp/agent\u007f.sock",
  "",
  undefined,
])("invalid or absent SSH agent socket %j is omitted", (socket) => {
  expect(sshEnvironment({ PATH: "/bin", SSH_AUTH_SOCK: socket })).toEqual({
    PATH: "/bin",
  });
});
