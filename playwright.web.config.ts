import { defineConfig, devices } from "@playwright/test";

// Browser tests of the web pages (npm run test:web). Playwright builds the site, serves it with
// `vite preview` (with the production Content-Security-Policy) and fakes the API and Cognito with
// page.route, so no AWS account is needed. Needs Chromium once: npx playwright install chromium
export default defineConfig({
  testDir: "./tests/web",
  timeout: 30_000,
  reporter: [["list"]],
  use: {
    ...devices["Desktop Chrome"],
    baseURL: "http://127.0.0.1:4173",
    trace: "retain-on-failure",
  },
  webServer: {
    command: "npx vite build web && npx vite preview web",
    url: "http://127.0.0.1:4173/index.html",
    reuseExistingServer: !process.env["CI"],
    timeout: 120_000,
  },
});
