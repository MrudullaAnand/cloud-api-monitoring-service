// Dashboard ("My checks"), check detail and usage pages.
import { expect, test } from "@playwright/test";
import { MockBackend, result } from "./mock-backend.js";

let mock: MockBackend;

test.beforeEach(async ({ page }) => {
  mock = new MockBackend();
  await mock.install(page);
  await mock.seedSession(page);
});

test("empty state invites the user to create a first check", async ({ page }) => {
  await page.goto("/#/");
  await expect(page.getByText("You have no checks yet.")).toBeVisible();
  await page.getByRole("link", { name: "Create your first check" }).click();
  await expect(page.getByRole("heading", { name: "New check" })).toBeVisible();
});

test("list shows status, last result, uptime and next run for each check", async ({ page }) => {
  mock.addCheck({
    name: "Orders API",
    uptimePercent24h: 99.31,
    latestResult: { timestamp: new Date().toISOString(), passed: true, statusCode: 200, responseMs: 87, reason: null },
  });
  mock.addCheck({
    name: "Payments API",
    uptimePercent24h: 50,
    latestResult: { timestamp: new Date().toISOString(), passed: false, statusCode: 503, responseMs: 40, reason: "Expected status 200, got 503" },
  });
  mock.addCheck({ name: "Paused one", paused: true });
  mock.addCheck({ name: "Brand new" });
  await page.goto("/#/");

  const row = (name: string) => page.getByRole("row").filter({ has: page.getByRole("link", { name, exact: true }) });
  await expect(row("Orders API")).toContainText("Passing");
  await expect(row("Orders API")).toContainText("99.31%");
  await expect(row("Orders API")).toContainText("(200, 87 ms)");
  await expect(row("Orders API")).toContainText(/in \d+ min/);
  await expect(row("Payments API")).toContainText("Failing");
  await expect(row("Payments API")).toContainText("Expected status 200, got 503");
  await expect(row("Paused one")).toContainText("Paused");
  await expect(row("Paused one").getByRole("button", { name: "Resume Paused one" })).toBeVisible();
  await expect(row("Brand new")).toContainText("Waiting");
  await expect(row("Brand new")).toContainText("No results yet");
});

test("pause and resume send PATCH { paused } and refresh the list", async ({ page }) => {
  const check = mock.addCheck({ name: "Orders API" });
  await page.goto("/#/");

  await page.getByRole("button", { name: "Pause Orders API" }).click();
  await expect(page.locator(".form-status [role=status]")).toHaveText('"Orders API" is paused.');
  await expect(page.getByRole("button", { name: "Resume Orders API" })).toBeVisible();
  const patch = mock.requests.find((r) => r.method === "PATCH");
  expect(patch).toMatchObject({ path: `/checks/${check["id"]}`, body: { paused: true } });

  await page.getByRole("button", { name: "Resume Orders API" }).click();
  await expect(page.getByRole("button", { name: "Pause Orders API" })).toBeVisible();
  expect(mock.requests.filter((r) => r.method === "PATCH").at(-1)!.body).toEqual({ paused: false });
});

test("delete asks first: Cancel keeps the check, Delete removes it", async ({ page }) => {
  mock.addCheck({ name: "Orders API" });
  await page.goto("/#/");

  await page.getByRole("button", { name: "Delete Orders API" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText('Delete the check "Orders API"?');
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  expect(mock.requests.some((r) => r.method === "DELETE")).toBe(false);

  await page.getByRole("button", { name: "Delete Orders API" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
  await expect(page.locator(".form-status [role=status]")).toHaveText('"Orders API" was deleted.');
  await expect(page.getByText("You have no checks yet.")).toBeVisible();
  expect(mock.requests.filter((r) => r.method === "DELETE")).toHaveLength(1);
});

test("check detail shows rules, stats and failure reasons", async ({ page }) => {
  const check = mock.addCheck({ name: "Orders API", rules: [{ type: "status-equals", status: 200 }, { type: "max-response-ms", ms: 500 }] });
  const id = String(check["id"]);
  mock.results[id] = [
    result(id, { passed: false, statusCode: 500, responseMs: 900, reason: "Expected status 200, got 500", correlationId: "corr-fail-1" }),
    result(id, { passed: true }),
  ];
  await page.goto(`/#/checks/${id}`);

  await expect(page.getByRole("heading", { name: "Orders API", level: 1 })).toBeVisible();
  await expect(page.getByText("Status is 200")).toBeVisible();
  await expect(page.getByText("Responds in under 500 ms")).toBeVisible();
  await expect(page.locator(".tile").filter({ hasText: "Uptime" })).toContainText("50%");
  await expect(page.getByRole("img", { name: /Response times of 2 runs/ })).toBeVisible();
  const failed = page.getByRole("row").filter({ hasText: "corr-fail-1" });
  await expect(failed).toContainText("Failed");
  await expect(failed).toContainText("Expected status 200, got 500");

  await page.getByLabel("Period").selectOption({ label: "Last 7 days" });
  await expect.poll(() => mock.requests.at(-1)?.path).toBe(`/checks/${id}/stats?hours=168`);
});

test("a check that does not exist (or is someone else's) shows a friendly 404", async ({ page }) => {
  await page.goto("/#/checks/does-not-exist");
  await expect(page.getByRole("alert")).toHaveText("Check not found. It may have been deleted.");
});

test("usage page compares checks and runs with the limits", async ({ page }) => {
  await page.goto("/#/usage");
  await expect(page.getByText("2 of 10")).toBeVisible();
  await expect(page.getByText("340 of 20000")).toBeVisible();
  await expect(page.getByRole("meter", { name: "Checks" })).toHaveAttribute("value", "2");
});
