// Create / edit form: browser validation, API field errors (400), limit (409), templates, keyboard.
import { expect, test, type Page } from "@playwright/test";
import { MockBackend } from "./mock-backend.js";

let mock: MockBackend;

test.beforeEach(async ({ page }) => {
  mock = new MockBackend();
  await mock.install(page);
  await mock.seedSession(page);
});

async function fillBasics(page: Page, name = "Orders API", url = "https://api.example.com/health") {
  await page.getByLabel("Name").fill(name);
  await page.getByLabel("URL to check (GET)").fill(url);
}

test("creates a check with custom rules and opens its page", async ({ page }) => {
  await page.goto("/#/checks/new");
  await fillBasics(page);
  await page.getByLabel("How often").selectOption("10");
  await page.getByRole("button", { name: "Add rule" }).click();
  await page.getByLabel("Milliseconds (rule 2)").fill("800");
  await page.getByRole("button", { name: "Create check" }).click();

  await expect(page.getByRole("heading", { name: "Orders API", level: 1 })).toBeVisible();
  await expect(page.getByRole("status").first()).toContainText('Check "Orders API" created.');
  const post = mock.requests.find((r) => r.method === "POST")!;
  expect(post.body).toEqual({
    name: "Orders API",
    url: "https://api.example.com/health",
    intervalMinutes: 10,
    rules: [{ type: "status-equals", status: 200 }, { type: "max-response-ms", ms: 800 }],
  });
});

test("obvious mistakes are caught in the browser before any request", async ({ page }) => {
  await page.goto("/#/checks/new");
  await page.getByLabel("URL to check (GET)").fill("not a url");
  await page.getByLabel("Status code (rule 1)").fill("42");
  await page.getByRole("button", { name: "Create check" }).click();

  await expect(page.locator("#err-name")).toHaveText("Enter a name.");
  await expect(page.locator("#err-url")).toContainText("http:// or https://");
  await expect(page.locator("#err-rules-0-status")).toHaveText("Enter a status code from 100 to 599.");
  await expect(page.getByLabel("Name")).toHaveAttribute("aria-invalid", "true");
  await expect(page.getByLabel("Name")).toBeFocused();
  expect(mock.requests.some((r) => r.method === "POST")).toBe(false);
});

test("400 validation errors from the API appear next to the right fields", async ({ page }) => {
  mock.respondOnce("POST", "/checks", 400, {
    error: { code: "validation_error", message: "name: Too big: expected string to have <=100 characters; rules.0.status: Too big: expected number to be <=599" },
  });
  await page.goto("/#/checks/new");
  await fillBasics(page);
  await page.getByRole("button", { name: "Create check" }).click();

  await expect(page.locator("#err-name")).toHaveText("Too big: expected string to have <=100 characters");
  await expect(page.locator("#err-rules-0-status")).toHaveText("Too big: expected number to be <=599");
  await expect(page.getByLabel("Status code (rule 1)")).toHaveAttribute("aria-invalid", "true");
  await expect(page.getByRole("alert").first()).toHaveText("Please fix the errors marked below.");
  await expect(page.getByLabel("Name")).toBeFocused();
});

test("an unsafe URL refused by the API is shown on the URL field", async ({ page }) => {
  mock.respondOnce("POST", "/checks", 400, { error: { code: "unsafe_url", message: "Private and internal addresses cannot be checked" } });
  await page.goto("/#/checks/new");
  await fillBasics(page, "Metadata", "http://169.254.169.254/latest/");
  await page.getByRole("button", { name: "Create check" }).click();
  await expect(page.locator("#err-url")).toHaveText("Private and internal addresses cannot be checked");
});

test("409 limit reached shows the API's message and a link to Usage", async ({ page }) => {
  mock.respondOnce("POST", "/checks", 409, { error: { code: "check_limit_reached", message: "Check limit reached (10). Ask an admin to raise it." } });
  await page.goto("/#/checks/new");
  await fillBasics(page);
  await page.getByRole("button", { name: "Create check" }).click();

  await expect(page.getByRole("alert")).toHaveText("Check limit reached (10). Ask an admin to raise it.");
  await page.getByRole("link", { name: "Usage page" }).click();
  await expect(page.getByRole("heading", { name: "Usage" })).toBeVisible();
});

test("templates from GET /templates are offered and sent as templateId", async ({ page }) => {
  await page.goto("/#/checks/new");
  await page.getByLabel("Template").selectOption({ label: "JSON field equals value" });
  await expect(page.getByText("Status is 200 and a JSON field has the expected value.")).toBeVisible();
  await expect(page.getByRole("group", { name: /Rules/ })).toBeHidden();
  await fillBasics(page, "Status field");
  await page.getByLabel("JSON field path").fill("data.status");
  await page.getByLabel("Expected value").fill('"ok"');
  await page.getByRole("button", { name: "Create check" }).click();

  await expect(page.getByRole("heading", { name: "Status field", level: 1 })).toBeVisible();
  expect(mock.requests.find((r) => r.method === "POST")!.body).toEqual({
    templateId: "json-field-equals",
    name: "Status field",
    url: "https://api.example.com/health",
    intervalMinutes: 5,
    field: "data.status",
    value: "ok",
  });
});

test("edit form is pre-filled and saves with PATCH", async ({ page }) => {
  const check = mock.addCheck({ name: "Orders API", rules: [{ type: "json-field-equals", path: "status", value: "200" }] });
  await page.goto(`/#/checks/${check["id"]}/edit`);
  await expect(page.getByLabel("Name")).toHaveValue("Orders API");
  await expect(page.getByLabel("Expected value (rule 1)")).toHaveValue('"200"'); // the string "200", not the number
  await page.getByLabel("Name").fill("Orders API v2");
  await page.getByRole("button", { name: "Save changes" }).click();

  await expect(page.getByRole("heading", { name: "Orders API v2", level: 1 })).toBeVisible();
  const patch = mock.requests.find((r) => r.method === "PATCH")!;
  expect(patch.body).toMatchObject({ name: "Orders API v2", rules: [{ type: "json-field-equals", path: "status", value: "200" }] });
});

test("the form works with the keyboard only: Tab order and Enter to submit", async ({ page }) => {
  await page.goto("/#/checks/new");
  await page.getByLabel("Template").focus();

  await page.keyboard.press("Tab");
  await expect(page.getByLabel("Name")).toBeFocused();
  await page.keyboard.type("Keyboard check");
  await page.keyboard.press("Tab");
  await expect(page.getByLabel("URL to check (GET)")).toBeFocused();
  await page.keyboard.type("https://api.example.com/kb");
  await page.keyboard.press("Tab");
  await expect(page.getByLabel("How often")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByLabel("Rule 1", { exact: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByLabel("Status code (rule 1)")).toBeFocused();
  await page.keyboard.press("Enter"); // Enter in a field submits the form

  await expect(page.getByRole("heading", { name: "Keyboard check", level: 1 })).toBeVisible();
});
