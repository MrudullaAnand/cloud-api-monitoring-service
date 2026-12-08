// Cross-site scripting: text from the API (check names, URLs, failure reasons) must be shown as
// text and never run. If any payload ran, it would set window.__xss.
import { expect, test } from "@playwright/test";
import { MockBackend, result, ROOT } from "./mock-backend.js";

const SCRIPT = "<script>window.__xss = 'script'</script>";
const IMG = `<img src=x onerror="window.__xss = 'img'">`;
const SVG = `"><svg onload="window.__xss = 'svg'">`;

let mock: MockBackend;
const pageErrors: string[] = [];

test.beforeEach(async ({ page }) => {
  mock = new MockBackend();
  await mock.install(page);
  pageErrors.length = 0;
  page.on("pageerror", (error) => pageErrors.push(error.message));
});

test("payloads in a check name, URL and failure reason are shown as text and never run", async ({ page }) => {
  const check = mock.addCheck({
    name: `${SCRIPT}${IMG}`,
    url: `https://example.com/${SVG}`,
    latestResult: { timestamp: new Date().toISOString(), passed: false, statusCode: 500, responseMs: 10, reason: IMG },
  });
  const id = String(check["id"]);
  mock.results[id] = [result(id, { passed: false, reason: SVG, correlationId: IMG })];
  await mock.seedSession(page);

  // Dashboard
  await page.goto("/#/");
  await expect(page.getByRole("link", { name: `${SCRIPT}${IMG}`, exact: true })).toBeVisible();
  await expect(page.locator("tbody .url")).toHaveText(`https://example.com/${SVG}`);
  await expect(page.locator("tbody .reason")).toHaveText(IMG);

  // The delete dialog repeats the name: still text.
  await page.getByRole("button", { name: `Delete ${SCRIPT}${IMG}` }).click();
  await expect(page.getByRole("dialog")).toContainText(SCRIPT);
  await page.keyboard.press("Escape");

  // Detail page (title, URL, reasons, correlation id) and the edit form.
  await page.getByRole("link", { name: `${SCRIPT}${IMG}`, exact: true }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(`${SCRIPT}${IMG}`);
  await expect(page.getByRole("row").filter({ hasText: SVG })).toBeVisible();
  await page.goto(`/#/checks/${id}/edit`);
  await expect(page.getByLabel("Name")).toHaveValue(`${SCRIPT}${IMG}`);

  // Nothing ran, and no element was created from the payloads.
  expect(await page.evaluate("window.__xss")).toBeUndefined();
  expect(await page.locator("main img, main script, main svg[onload]").count()).toBe(0);
  expect(pageErrors).toEqual([]);
});

test("payloads in admin data (an account's email) are shown as text", async ({ page }) => {
  mock.user = ROOT;
  mock.adminUsers[0]!["email"] = IMG;
  await mock.seedSession(page);
  await page.goto("/#/admin/users");

  await expect(page.getByRole("cell", { name: IMG, exact: true })).toBeVisible();
  expect(await page.evaluate("window.__xss")).toBeUndefined();
  expect(await page.locator("main img").count()).toBe(0);
});
