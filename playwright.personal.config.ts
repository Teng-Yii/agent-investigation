import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests/personal-e2e",
  workers: 1,
  retries: 0,
  timeout: 90000,
  use: { baseURL: "http://127.0.0.1:4331", trace: "retain-on-failure" },
  projects: [
    { name: "chromium", use: { browserName: "chromium", channel: "chrome" } },
  ],
  webServer: {
    command: "node scripts/start-demo.mjs --team --e2e --port 4331",
    url: "http://127.0.0.1:4331/health",
    reuseExistingServer: false,
    timeout: 45000,
  },
});
