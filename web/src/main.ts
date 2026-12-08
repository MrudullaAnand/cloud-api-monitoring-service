// Start-up: read /config.json, connect sign-in and API, then show the page for the current URL.
import "./styles.css";
import { createApi } from "./api.js";
import { startApp, type App, type RouteDef } from "./app.js";
import { createAuth } from "./auth.js";
import { ConfigError, loadConfig } from "./config.js";
import { h, replaceChildren } from "./dom.js";
import { EXPIRED_MESSAGE } from "./errors.js";
import { adminHealthPage } from "./pages/admin-health.js";
import { adminUsersPage } from "./pages/admin-users.js";
import { checkDetailPage } from "./pages/check-detail.js";
import { editCheckPage, newCheckPage } from "./pages/check-form.js";
import { dashboardPage } from "./pages/dashboard.js";
import { signInPage } from "./pages/signin.js";
import { usagePage } from "./pages/usage.js";

const routes: RouteDef[] = [
  { pattern: "/signin", access: "public", title: "Sign in", page: signInPage },
  { pattern: "/", access: "user", title: "My checks", page: dashboardPage },
  { pattern: "/checks/new", access: "user", title: "New check", page: newCheckPage },
  { pattern: "/checks/:id", access: "user", title: "Check", page: checkDetailPage },
  { pattern: "/checks/:id/edit", access: "user", title: "Edit check", page: editCheckPage },
  { pattern: "/usage", access: "user", title: "Usage", page: usagePage },
  { pattern: "/admin/users", access: "admin", title: "Accounts", page: adminUsersPage },
  { pattern: "/admin/health", access: "admin", title: "Health", page: adminHealthPage },
];

async function main(): Promise<void> {
  const root = document.getElementById("app")!;
  let config;
  try {
    config = await loadConfig();
  } catch (error) {
    const text = error instanceof ConfigError ? error.message : "The site could not start.";
    replaceChildren(root, h("main", { id: "main" }, h("h1", {}, "The site is not configured"), h("p", { class: "message error", role: "alert" }, text)));
    return;
  }

  const auth = createAuth(config);
  let app: App | undefined;
  // Called by the API client when the session cannot be refreshed: clear it and go to sign-in.
  const onSessionExpired = () => {
    auth.signOut();
    app?.flash(EXPIRED_MESSAGE, "error");
    app?.navigate("#/signin");
  };
  const api = createApi(config, auth, onSessionExpired);
  app = startApp(root, { config, auth, api }, routes);
}

void main();
