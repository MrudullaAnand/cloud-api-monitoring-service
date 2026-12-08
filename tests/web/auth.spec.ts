// Sign-in, token storage, refresh, expiry and sign-out.
import { expect, test } from "@playwright/test";
import { CONFIG, MockBackend } from "./mock-backend.js";

const PASSWORD = "Correct-Horse-Battery-9";
let mock: MockBackend;

test.beforeEach(async ({ page }) => {
  mock = new MockBackend();
  await mock.install(page);
});

async function signIn(page: import("@playwright/test").Page, password = PASSWORD) {
  await page.goto("/#/signin");
  await page.getByLabel("Email").fill("alice@example.com");
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

test("sign in with SRP shows the dashboard; the password never leaves the browser", async ({ page }) => {
  mock.addCheck({ name: "Orders API" });
  await signIn(page);

  await expect(page.getByRole("heading", { name: "My checks" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Orders API", exact: true })).toBeVisible();
  await expect(page.getByText("alice@example.com")).toBeVisible();

  // SRP: Cognito got a challenge answer, never the password itself.
  expect(mock.cognitoCalls.map((c) => c.target)).toEqual(["InitiateAuth", "RespondToAuthChallenge"]);
  for (const call of mock.cognitoCalls) expect(call.body).not.toContain(PASSWORD);
  for (const request of mock.requests) expect(JSON.stringify(request)).not.toContain(PASSWORD);

  // The API got the ID token as a Bearer token.
  expect(mock.requests[0]!.authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);

  // Tokens are in sessionStorage only.
  const stored = await page.evaluate("[Object.keys(sessionStorage).join(' '), Object.keys(localStorage).length]");
  expect((stored as [string, number])[0]).toContain(`CognitoIdentityServiceProvider.${CONFIG.app_client_id}`);
  expect((stored as [string, number])[1]).toBe(0);
});

test("wrong password shows a friendly error and stays on sign-in", async ({ page }) => {
  mock.signInAccepted = false;
  await signIn(page, "wrong-password");

  await expect(page.getByRole("alert")).toHaveText("Wrong email or password.");
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await expect(page.getByLabel("Password")).toBeFocused();
  expect(mock.requests).toHaveLength(0);
});

test("empty sign-in form is caught in the browser", async ({ page }) => {
  await page.goto("/#/signin");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("alert")).toHaveText("Enter your email and password.");
  expect(mock.cognitoCalls).toHaveLength(0);
});

test("first sign-in with a temporary password asks for a new one", async ({ page }) => {
  mock.newPasswordRequired = true;
  await signIn(page);
  await expect(page.getByRole("heading", { name: "Choose a new password" })).toBeVisible();
  await page.getByLabel("New password").fill("A-brand-new-Passw0rd");
  await page.getByRole("button", { name: "Save new password" }).click();
  await expect(page.getByRole("heading", { name: "My checks" })).toBeVisible();
});

test("pages need a session: going to the dashboard while signed out redirects to sign-in", async ({ page }) => {
  await page.goto("/#/");
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  expect(mock.requests).toHaveLength(0);
});

test("expired session that cannot be refreshed redirects to sign-in with a message", async ({ page }) => {
  mock.refreshAccepted = false;
  await mock.seedSession(page, { expired: true });
  await page.goto("/#/");

  // The Cognito library retries a failed refresh with back-off (about 6 s) before giving up.
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("alert")).toHaveText("Your session has expired. Please sign in again.");
  expect(mock.cognitoCalls.map((c) => c.target)).toContain("InitiateAuth"); // it did try to refresh
  expect(await page.evaluate("sessionStorage.length")).toBe(0);
});

test("expired ID token is refreshed silently when the refresh token still works", async ({ page }) => {
  mock.addCheck({ name: "Still here" });
  await mock.seedSession(page, { expired: true });
  await page.goto("/#/");

  await expect(page.getByRole("link", { name: "Still here", exact: true })).toBeVisible();
  const refresh = mock.cognitoCalls.find((c) => c.target === "InitiateAuth");
  expect(JSON.parse(refresh!.body).AuthFlow).toBe("REFRESH_TOKEN_AUTH");
});

test("a 401 from the API triggers one refresh and a retry", async ({ page }) => {
  mock.addCheck({ name: "After retry" });
  mock.respondOnce("GET", "/checks", 401, { message: "Unauthorized" });
  await mock.seedSession(page);
  await page.goto("/#/");

  await expect(page.getByRole("link", { name: "After retry", exact: true })).toBeVisible();
  expect(mock.requests.filter((r) => r.path === "/checks")).toHaveLength(2);
});

test("a 401 that survives the refresh ends the session", async ({ page }) => {
  mock.respondAlways("GET", "/checks", 401, { message: "Unauthorized" });
  await mock.seedSession(page);
  await page.goto("/#/");

  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveText("Your session has expired. Please sign in again.");
});

test("sign out clears every stored token", async ({ page }) => {
  await signIn(page);
  await expect(page.getByRole("heading", { name: "My checks" })).toBeVisible();
  await page.getByRole("button", { name: "Sign out" }).click();

  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await expect(page.getByRole("status")).toHaveText("You are signed out.");
  expect(await page.evaluate("sessionStorage.length")).toBe(0);
  await expect.poll(() => mock.cognitoCalls.map((c) => c.target)).toContain("RevokeToken"); // refresh token revoked
  await page.goto("/#/usage");
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
});

test("a missing /config.json gives a clear message", async ({ page }) => {
  await page.unroute("**/config.json");
  await page.route("**/config.json", (route) => route.fulfill({ status: 404, body: "" }));
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "The site is not configured" })).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("/config.json is missing");
});
