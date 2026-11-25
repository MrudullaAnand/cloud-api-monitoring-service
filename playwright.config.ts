import { defineConfig } from "@playwright/test";

// We use Playwright only as a test runner for plain Node code (no browsers).
export default defineConfig({
  testDir: "./tests",
  timeout: 15_000,
  reporter: [["list"]],
});
