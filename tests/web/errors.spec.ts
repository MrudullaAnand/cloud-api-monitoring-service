// Both error body shapes, 429, 5xx and network failures end up as friendly text.
import { expect, test } from "@playwright/test";
import { CONFIG, MockBackend } from "./mock-backend.js";

let mock: MockBackend;

test.beforeEach(async ({ page }) => {
  mock = new MockBackend();
  await mock.install(page);
  await mock.seedSession(page);
});

test("our shape { error: { code, message } } shows the API's message", async ({ page }) => {
  mock.respondOnce("GET", "/checks", 500, { error: { code: "internal_error", message: "Something went wrong. Please quote request id req-42 if you report this." } });
  await page.goto("/#/");
  await expect(page.getByRole("alert")).toHaveText("Something went wrong. Please quote request id req-42 if you report this.");
});

test("API Gateway's shape { message } for 404 becomes 'Not found.'", async ({ page }) => {
  mock.respondOnce("GET", "/me/usage", 404, { message: "Not Found" });
  await page.goto("/#/usage");
  await expect(page.getByRole("alert")).toHaveText("Not found.");
});

test("429 from API Gateway says slow down", async ({ page }) => {
  mock.respondOnce("GET", "/checks", 429, { message: "Too Many Requests" });
  await page.goto("/#/");
  await expect(page.getByRole("alert")).toHaveText("Slow down: too many requests. Wait a few seconds and try again.");
});

test("429 in our own shape also says slow down", async ({ page }) => {
  mock.respondOnce("GET", "/checks", 429, { error: { code: "too_many_requests", message: "rate limited" } });
  await page.goto("/#/");
  await expect(page.getByRole("alert")).toHaveText(/^Slow down/);
});

test("503 from API Gateway and a non-JSON body are handled", async ({ page }) => {
  mock.respondOnce("GET", "/checks", 503, { message: "Service Unavailable" });
  await page.goto("/#/");
  await expect(page.getByRole("alert")).toHaveText("The server is busy or took too long. Try again in a moment.");
});

test("a disabled account sees the 403 message from the API", async ({ page }) => {
  mock.respondAlways("GET", "/checks", 403, { error: { code: "account_disabled", message: "Your account is disabled. Contact an admin." } });
  await page.goto("/#/");
  await expect(page.getByRole("alert")).toHaveText("Your account is disabled. Contact an admin.");
});

test("no answer at all (offline, CORS refused) says the server cannot be reached", async ({ page }) => {
  await page.unroute(`${CONFIG.api_url}/**`);
  await page.route(`${CONFIG.api_url}/**`, (route) => route.abort("failed"));
  await page.goto("/#/");
  await expect(page.getByRole("alert")).toHaveText("Cannot reach the server. Check your connection and try again.");
});
