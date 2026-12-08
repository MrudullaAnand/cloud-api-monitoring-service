import { defineConfig } from "@playwright/test";

// We use Playwright only as a test runner for plain Node code (no browsers).
// The browser tests of the web pages live in tests/web and use playwright.web.config.ts.
export default defineConfig({
  testDir: "./tests",
  testIgnore: ["web/**"],
  timeout: 15_000,
  reporter: [["list"]],
});
