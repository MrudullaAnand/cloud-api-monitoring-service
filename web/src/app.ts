// The app shell: a tiny hash router ("#/checks/abc"), the page header with navigation, and
// shared helpers for messages. Hash routing means CloudFront only ever serves /index.html,
// so no "send every unknown path to index.html" rule is needed.
import type { Api } from "./api.js";
import type { Auth, SignedInUser } from "./auth.js";
import type { AppConfig } from "./config.js";
import { button, h, link, replaceChildren, type Child } from "./dom.js";
import { ApiFailure } from "./errors.js";

export interface App {
  config: AppConfig;
  auth: Auth;
  api: Api;
  user(): SignedInUser | null;
  navigate(hash: string): void;
  /** A message shown at the top of the NEXT page (e.g. "Check created"). */
  flash(message: string, kind?: "info" | "error"): void;
}

export type Access = "public" | "user" | "admin";
export type Page = (app: App, view: HTMLElement, params: Record<string, string>) => Promise<void> | void;

export interface RouteDef {
  pattern: string; // "/checks/:id"
  access: Access;
  title: string;
  page: Page;
}

let pendingFlash: { message: string; kind: "info" | "error" } | null = null;

export function startApp(root: HTMLElement, base: Omit<App, "navigate" | "flash" | "user">, routes: RouteDef[]): App {
  const app: App = {
    ...base,
    user: () => base.auth.currentUser(),
    navigate(hash) {
      if (location.hash === hash) void render();
      else location.hash = hash;
    },
    flash(message, kind = "info") {
      pendingFlash = { message, kind };
    },
  };

  async function render(): Promise<void> {
    const path = (location.hash.replace(/^#/, "") || "/").split("?")[0]!;
    const user = app.user();
    const match = findRoute(routes, path);

    if (!match) return showPage(notFoundRoute, {});
    if (match.route.access !== "public" && !user) {
      app.navigate("#/signin");
      return;
    }
    if (match.route.access === "admin" && !user?.isAdmin) return showPage(adminOnlyRoute, {});
    return showPage(match.route, match.params);
  }

  async function showPage(route: RouteDef, params: Record<string, string>): Promise<void> {
    document.title = `${route.title} - API Monitor`;
    const view = h("div", { class: "view" });
    const flash = pendingFlash;
    pendingFlash = null;
    replaceChildren(
      root,
      h("a", { class: "skip-link", href: "#main" }, "Skip to content"),
      header(app, location.hash),
      h("main", { id: "main", tabindex: -1 }, flash ? message(flash.message, flash.kind) : null, view),
    );
    // Make the skip link work without changing the route.
    root.querySelector<HTMLAnchorElement>(".skip-link")!.addEventListener("click", (event) => {
      event.preventDefault();
      root.querySelector<HTMLElement>("main")!.focus();
    });
    const result = route.page(app, view, params);
    // Move keyboard/screen-reader focus to the new page's heading.
    view.querySelector<HTMLElement>("h1")?.focus();
    await result;
  }

  window.addEventListener("hashchange", () => void render());
  void render();
  return app;
}

function findRoute(routes: RouteDef[], path: string): { route: RouteDef; params: Record<string, string> } | null {
  const parts = path.split("/").filter(Boolean);
  for (const route of routes) {
    const want = route.pattern.split("/").filter(Boolean);
    if (want.length !== parts.length) continue;
    const params: Record<string, string> = {};
    const ok = want.every((segment, i) => {
      if (segment.startsWith(":")) {
        try {
          params[segment.slice(1)] = decodeURIComponent(parts[i]!);
          return true;
        } catch {
          return false;
        }
      }
      return segment === parts[i];
    });
    if (ok) return { route, params };
  }
  return null;
}

function header(app: App, currentHash: string): HTMLElement {
  const user = app.user();
  const nav = (href: string, label: string) =>
    h("li", {}, link(href, label, { "aria-current": isCurrent(currentHash, href) ? "page" : null }));

  return h(
    "header",
    { class: "site-header" },
    h("a", { class: "brand", href: user ? "#/" : "#/signin" }, "API Monitor"),
    user
      ? h(
          "nav",
          { "aria-label": "Main" },
          h(
            "ul",
            {},
            nav("#/", "My checks"),
            nav("#/checks/new", "New check"),
            nav("#/usage", "Usage"),
            // Shown only to admins. The API still refuses non-admins with 403 on its own.
            user.isAdmin ? nav("#/admin/users", "Accounts") : null,
            user.isAdmin ? nav("#/admin/health", "Health") : null,
          ),
        )
      : null,
    user
      ? h(
          "div",
          { class: "account" },
          h("span", { class: "who" }, user.email, user.isAdmin ? " (admin)" : ""),
          button("Sign out", () => {
            app.auth.signOut();
            app.flash("You are signed out.");
            app.navigate("#/signin");
          }, { class: "secondary" }),
        )
      : null,
  );
}

function isCurrent(currentHash: string, href: string): boolean {
  const current = currentHash || "#/";
  return current === href;
}

/** An info message (polite) or an error (announced at once by screen readers). */
export function message(text: string, kind: "info" | "error" = "info"): HTMLElement {
  return h("p", { class: `message ${kind}`, role: kind === "error" ? "alert" : "status" }, text);
}

/** Error box for any thrown error; only ApiFailure messages are shown word for word. */
export function errorMessage(error: unknown): HTMLElement {
  return message(error instanceof ApiFailure ? error.message : "Something went wrong. Please try again.", "error");
}

/** Shows "Loading..." in the slot, runs load(), then shows its content or the error. */
export async function loadInto(slot: HTMLElement, load: () => Promise<Child | Child[]>): Promise<void> {
  replaceChildren(slot, h("p", { class: "loading", role: "status" }, "Loading..."));
  try {
    const content = await load();
    replaceChildren(slot, ...(Array.isArray(content) ? content : [content]));
  } catch (error) {
    replaceChildren(slot, errorMessage(error));
  }
}

export function pageTitle(text: string): HTMLHeadingElement {
  return h("h1", { tabindex: -1 }, text);
}

const notFoundRoute: RouteDef = {
  pattern: "",
  access: "public",
  title: "Not found",
  page: (_app, view) => {
    replaceChildren(view, pageTitle("Page not found"), h("p", {}, link("#/", "Go to my checks")));
  },
};

const adminOnlyRoute: RouteDef = {
  pattern: "",
  access: "user",
  title: "Admins only",
  page: (_app, view) => {
    replaceChildren(view, pageTitle("Admins only"), message("This page is only for admins.", "error"), h("p", {}, link("#/", "Go to my checks")));
  },
};
