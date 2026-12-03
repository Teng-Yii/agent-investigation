import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "tests/e2e",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 30000,
  use: { baseURL: "http://127.0.0.1:4322", trace: "retain-on-failure" },
  projects: [
    { name: "chromium", use: { browserName: "chromium", channel: "chrome" } },
  ],
  webServer: {
    command: "node scripts/start-demo.mjs --e2e",
    url: "http://127.0.0.1:4322/health",
    reuseExistingServer: false,
    timeout: 45000,
  },
});
