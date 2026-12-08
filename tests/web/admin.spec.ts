// Admin pages: hidden from normal users, working for admins, and a 403 is handled anyway.
import { expect, test } from "@playwright/test";
import { ALICE, MockBackend, ROOT } from "./mock-backend.js";

let mock: MockBackend;

test.beforeEach(async ({ page }) => {
  mock = new MockBackend();
  await mock.install(page);
});

test("normal users see no admin links, and admin URLs show 'Admins only' without calling the API", async ({ page }) => {
  mock.user = ALICE;
  await mock.seedSession(page);
  await page.goto("/#/");
  const nav = page.getByRole("navigation", { name: "Main" });
  await expect(nav.getByRole("link", { name: "My checks" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Accounts" })).toHaveCount(0);
  await expect(nav.getByRole("link", { name: "Health" })).toHaveCount(0);

  await page.goto("/#/admin/users");
  await expect(page.getByRole("heading", { name: "Admins only" })).toBeVisible();
  await page.goto("/#/admin/health");
  await expect(page.getByRole("heading", { name: "Admins only" })).toBeVisible();
  expect(mock.requests.some((r) => r.path.startsWith("/admin"))).toBe(false);
});

test("admins see Accounts and can disable and enable an account", async ({ page }) => {
  mock.user = ROOT;
  await mock.seedSession(page);
  await page.goto("/#/");
  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Accounts" }).click();

  const alice = page.getByRole("row").filter({ hasText: "alice@example.com" });
  await expect(alice).toContainText("Active");
  await expect(alice).toContainText("2 / 10");
  await expect(alice).toContainText("340 / 20000");

  await alice.getByRole("button", { name: "Disable alice@example.com" }).click();
  await expect(page.locator(".form-status [role=status]")).toHaveText("alice@example.com is now disabled.");
  await expect(alice).toContainText("Disabled");
  expect(mock.requests.find((r) => r.method === "PATCH")).toMatchObject({ path: `/admin/users/${ALICE.sub}`, body: { disabled: true } });

  await alice.getByRole("button", { name: "Enable alice@example.com" }).click();
  await expect(alice).toContainText("Active");
});

test("admins can set a limit and reset another to the default", async ({ page }) => {
  mock.user = ROOT;
  await mock.seedSession(page);
  await page.goto("/#/admin/users");

  await page.getByLabel("Max checks for alice@example.com").fill("25");
  await page.getByLabel("Max runs / month for alice@example.com").fill("");
  await page.getByRole("button", { name: "Save limits for alice@example.com" }).click();
  await expect(page.locator(".form-status [role=status]")).toHaveText("Limits saved for alice@example.com.");
  expect(mock.requests.find((r) => r.method === "PATCH")!.body).toEqual({ maxChecks: 25, maxRunsPerMonth: null });

  await page.getByLabel("Max checks for alice@example.com").fill("-3");
  await page.getByRole("button", { name: "Save limits for alice@example.com" }).click();
  await expect(page.getByRole("alert")).toContainText("whole numbers above 0");
});

test("the API's own errors on admin actions are shown (cannot disable yourself)", async ({ page }) => {
  mock.user = ROOT;
  mock.respondOnce("PATCH", `/admin/users/${ROOT.sub}`, 400, { error: { code: "cannot_disable_self", message: "Admins cannot disable their own account" } });
  await mock.seedSession(page);
  await page.goto("/#/admin/users");
  await page.getByRole("button", { name: "Disable root@example.com" }).click();
  await expect(page.getByRole("alert")).toHaveText("Admins cannot disable their own account");
});

test("a 403 from the API is handled even if the page was shown (e.g. admin role removed)", async ({ page }) => {
  mock.user = ROOT;
  mock.respondAlways("GET", "/admin/users", 403, { error: { code: "forbidden", message: "Admin access required" } });
  await mock.seedSession(page);
  await page.goto("/#/admin/users");
  await expect(page.getByRole("alert")).toHaveText("Admin access required");
});

test("health page shows queue depth, dead letters and the last dispatcher run", async ({ page }) => {
  mock.user = ROOT;
  mock.health.deadLetters = 3;
  mock.health.queueDepth = 7;
  await mock.seedSession(page);
  await page.goto("/#/admin/health");

  await expect(page.locator(".tile").filter({ hasText: "Queue depth" })).toContainText("7");
  await expect(page.locator(".tile").filter({ hasText: "Dead letters" })).toContainText("3");
  await expect(page.getByRole("alert")).toContainText("3 job(s) are in the dead-letter queue");
  await expect(page.getByText("dsp-123")).toBeVisible();
  await expect(page.getByText(/2 min ago/)).toBeVisible();

  mock.health.deadLetters = 0;
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("health page warns when the dispatcher has not run recently", async ({ page }) => {
  mock.user = ROOT;
  mock.health.lastDispatcherRun = null as never;
  await mock.seedSession(page);
  await page.goto("/#/admin/health");
  await expect(page.getByRole("alert")).toContainText("has not run in the last 15 minutes");
  await expect(page.getByText("The dispatcher has never run.")).toBeVisible();
});
