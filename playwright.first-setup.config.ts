import { defineConfig } from "@playwright/test";
import managed from "./playwright.managed.config";
export default defineConfig({
  ...managed,
  testMatch: "first-setup.spec.ts",
  use: {
    ...managed.use,
    baseURL: "http://127.0.0.1:14339",
    trace: "off",
    actionTimeout: 12000,
  },
  webServer: {
    command: "node tests/support/start-managed-workbench.mjs --first-use",
    url: "http://127.0.0.1:14339/health",
    timeout: 60000,
    reuseExistingServer: false,
  },
});
