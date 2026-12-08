// Admin "Accounts": every account with counts and limits; disable/enable and change limits.
// Only what PATCH /admin/users/{id} supports. Admins never see other users' checks.
import { errorMessage, loadInto, message, pageTitle, type App } from "../app.js";
import { button, h, replaceChildren } from "../dom.js";
import type { AdminUser } from "../types.js";

export async function adminUsersPage(app: App, view: HTMLElement): Promise<void> {
  const slot = h("div");
  const status = h("div", { class: "form-status" });
  replaceChildren(
    view,
    pageTitle("Accounts"),
    h("p", { class: "hint" }, "Counts and limits only. Leave a limit empty to use the default."),
    status,
    slot,
  );
  const reload = () => loadInto(slot, async () => usersTable(app, await app.api.adminListUsers(), status, reload));
  await reload();
}

function usersTable(app: App, users: AdminUser[], status: HTMLElement, reload: () => Promise<void>): HTMLElement {
  if (users.length === 0) return h("p", {}, "No accounts yet. Accounts appear after their first sign-in.");
  return h(
    "table",
    { class: "responsive" },
    h("caption", { class: "visually-hidden" }, "Accounts"),
    h("thead", {}, h("tr", {}, ...["Email", "State", "Checks", "Runs this month", "Alerts", "Limits", "Access"].map((t) => h("th", { scope: "col" }, t)))),
    h("tbody", {}, ...users.map((user) => userRow(app, user, status, reload))),
  );
}

function userRow(app: App, user: AdminUser, status: HTMLElement, reload: () => Promise<void>): HTMLElement {
  const toggle = button(user.disabled ? "Enable" : "Disable", async () => {
    toggle.disabled = true;
    try {
      await app.api.adminUpdateUser(user.userId, { disabled: !user.disabled });
      replaceChildren(status, message(`${user.email} is now ${user.disabled ? "enabled" : "disabled"}.`));
      await reload();
    } catch (error) {
      replaceChildren(status, errorMessage(error));
      toggle.disabled = false;
    }
  }, { class: user.disabled ? "secondary" : "danger", "aria-label": `${user.disabled ? "Enable" : "Disable"} ${user.email}` });

  return h(
    "tr",
    { "data-user-id": user.userId },
    h("td", { "data-label": "Email" }, user.email),
    h("td", { "data-label": "State" }, h("span", { class: user.disabled ? "badge fail" : "badge ok" }, user.disabled ? "Disabled" : "Active")),
    h("td", { "data-label": "Checks" }, `${user.checkCount} / ${user.limits.maxChecks}`),
    h("td", { "data-label": "Runs this month" }, `${user.runsThisMonth} / ${user.limits.maxRunsPerMonth}`),
    h("td", { "data-label": "Alerts" }, String(user.alertsThisMonth)),
    h("td", { "data-label": "Limits" }, limitsForm(app, user, status, reload)),
    h("td", { "data-label": "Access" }, toggle),
  );
}

function limitsForm(app: App, user: AdminUser, status: HTMLElement, reload: () => Promise<void>): HTMLFormElement {
  const key = user.userId.replace(/[^A-Za-z0-9_-]/g, "_");
  const maxChecks = h("input", { id: `max-checks-${key}`, type: "number", min: 1, max: 100, inputmode: "numeric", placeholder: "default", value: user.limitOverrides.maxChecks ?? "" });
  const maxRuns = h("input", { id: `max-runs-${key}`, type: "number", min: 1, max: 100000, inputmode: "numeric", placeholder: "default", value: user.limitOverrides.maxRunsPerMonth ?? "" });
  const save = h("button", { type: "submit", class: "secondary", "aria-label": `Save limits for ${user.email}` }, "Save");
  const form = h(
    "form",
    { class: "limits", novalidate: true },
    h("label", { for: maxChecks.id }, "Max checks", h("span", { class: "visually-hidden" }, ` for ${user.email}`)),
    maxChecks,
    h("label", { for: maxRuns.id }, "Max runs / month", h("span", { class: "visually-hidden" }, ` for ${user.email}`)),
    maxRuns,
    save,
  );
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const checks = readLimit(maxChecks.value);
    const runs = readLimit(maxRuns.value);
    if (checks === undefined || runs === undefined) {
      replaceChildren(status, message("Limits must be whole numbers above 0, or empty for the default.", "error"));
      return;
    }
    save.disabled = true;
    try {
      await app.api.adminUpdateUser(user.userId, { maxChecks: checks, maxRunsPerMonth: runs });
      replaceChildren(status, message(`Limits saved for ${user.email}.`));
      await reload();
    } catch (error) {
      replaceChildren(status, errorMessage(error));
      save.disabled = false;
    }
  });
  return form;
}

/** "" -> null (back to the default), "25" -> 25, anything else -> undefined (invalid). */
function readLimit(text: string): number | null | undefined {
  if (text.trim() === "") return null;
  const value = Number(text);
  return Number.isInteger(value) && value > 0 ? value : undefined;
}
