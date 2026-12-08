// OPTIONAL real end-to-end test against the DEPLOYED site: real CloudFront, real Cognito SRP,
// real CORS, real API. Skipped unless all three variables are set (PowerShell):
//   $env:E2E_BASE_URL = terraform -chdir=infra output -raw web_url
//   $env:E2E_EMAIL = "alice@example.com"; $env:E2E_PASSWORD = "<password>"
//   npx playwright test -c playwright.web.config.ts e2e-deployed
// It creates one check and deletes it again.
import { expect, test } from "@playwright/test";

const baseUrl = process.env["E2E_BASE_URL"];
const email = process.env["E2E_EMAIL"];
const password = process.env["E2E_PASSWORD"];

test.describe("deployed site", () => {
  test.skip(!baseUrl || !email || !password, "set E2E_BASE_URL, E2E_EMAIL and E2E_PASSWORD to run against AWS");
  test.setTimeout(60_000);

  test("sign in, create a check, see it on the dashboard, delete it", async ({ page }) => {
    const errors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text()); // CSP and CORS problems show up here
    });
    const name = `e2e ${new Date().toISOString()}`;

    await page.goto(`${baseUrl!.replace(/\/+$/, "")}/#/signin`);
    await page.getByLabel("Email").fill(email!);
    await page.getByLabel("Password").fill(password!);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("heading", { name: "My checks" })).toBeVisible({ timeout: 20_000 });

    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "New check" }).click();
    await page.getByLabel("Name").fill(name);
    await page.getByLabel("URL to check (GET)").fill("https://example.com/");
    await page.getByLabel("How often").selectOption("30");
    await page.getByRole("button", { name: "Create check" }).click();
    await expect(page.getByRole("heading", { name, level: 1 })).toBeVisible({ timeout: 15_000 });

    await page.getByRole("link", { name: "My checks" }).first().click();
    await expect(page.getByRole("link", { name, exact: true })).toBeVisible();

    await page.getByRole("button", { name: `Delete ${name}` }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
    await expect(page.getByRole("link", { name, exact: true })).toHaveCount(0);

    expect(errors).toEqual([]);
  });
});
