import { defineConfig } from "@playwright/test";
import personal from "./playwright.personal.config";
export default defineConfig({
  ...personal,
  testDir: "tests/managed-e2e",
  testMatch: ["tutorial-shots.spec.ts", "project-first.spec.ts"],
  timeout: 180000,
  use: { ...personal.use, trace: "off", actionTimeout: 12000 },
  webServer: {
    command: "node tests/support/start-managed-workbench.mjs",
    url: "http://127.0.0.1:4331/health",
    timeout: 60000,
    reuseExistingServer: false,
  },
});
