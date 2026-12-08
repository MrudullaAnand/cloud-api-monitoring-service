// "My checks": every check with its status, last result, 24 h uptime and next run,
// plus pause/resume, edit and delete.
import { errorMessage, loadInto, message, pageTitle, type App } from "../app.js";
import { button, confirmDialog, h, link, replaceChildren } from "../dom.js";
import { dateTime, ms, percent, relative } from "../format.js";
import type { CheckListItem } from "../types.js";

export async function dashboardPage(app: App, view: HTMLElement): Promise<void> {
  const slot = h("div");
  const status = h("div", { class: "form-status" });
  replaceChildren(
    view,
    h("div", { class: "page-head" }, pageTitle("My checks"), link("#/checks/new", "New check", { class: "button" })),
    status,
    slot,
  );

  const reload = () =>
    loadInto(slot, async () => {
      const checks = await app.api.listChecks();
      if (checks.length === 0) {
        return h(
          "div",
          { class: "empty" },
          h("p", {}, "You have no checks yet."),
          h("p", {}, link("#/checks/new", "Create your first check")),
        );
      }
      return checksTable(app, checks, status, reload);
    });
  await reload();
}

function checksTable(app: App, checks: CheckListItem[], status: HTMLElement, reload: () => Promise<void>): HTMLElement {
  const rows = checks.map((check) => {
    const latest = check.latestResult;
    const pause = button(check.paused ? "Resume" : "Pause", async () => {
      pause.disabled = true;
      try {
        await app.api.updateCheck(check.id, { paused: !check.paused });
        replaceChildren(status, message(`"${check.name}" is ${check.paused ? "running again" : "paused"}.`));
        await reload();
      } catch (error) {
        replaceChildren(status, errorMessage(error));
        pause.disabled = false;
      }
    }, { class: "secondary", "aria-label": `${check.paused ? "Resume" : "Pause"} ${check.name}` });

    const remove = button("Delete", async () => {
      if (!(await confirmDialog(`Delete the check "${check.name}"? This cannot be undone.`, "Delete"))) return;
      try {
        await app.api.deleteCheck(check.id);
        replaceChildren(status, message(`"${check.name}" was deleted.`));
        await reload();
      } catch (error) {
        replaceChildren(status, errorMessage(error));
      }
    }, { class: "danger", "aria-label": `Delete ${check.name}` });

    return h(
      "tr",
      { "data-check-id": check.id },
      h("td", { "data-label": "Name" }, link(`#/checks/${encodeURIComponent(check.id)}`, check.name), h("div", { class: "url" }, check.url)),
      h("td", { "data-label": "Status" }, statusBadge(check)),
      h(
        "td",
        { "data-label": "Last result" },
        latest ? `${dateTime(latest.timestamp)} (${latest.statusCode ?? "no response"}, ${ms(latest.responseMs)})` : "No results yet",
        latest && !latest.passed && latest.reason ? h("div", { class: "reason" }, latest.reason) : null,
      ),
      h("td", { "data-label": "Uptime 24 h" }, percent(check.uptimePercent24h)),
      h("td", { "data-label": "Next run" }, check.paused ? "Paused" : relative(check.nextRunAt)),
      h(
        "td",
        { "data-label": "Actions", class: "row-actions" },
        pause,
        link(`#/checks/${encodeURIComponent(check.id)}/edit`, "Edit", { class: "button secondary", "aria-label": `Edit ${check.name}` }),
        remove,
      ),
    );
  });

  return h(
    "table",
    { class: "responsive" },
    h("caption", { class: "visually-hidden" }, "Your checks"),
    h(
      "thead",
      {},
      h("tr", {}, ...["Name", "Status", "Last result", "Uptime 24 h", "Next run", "Actions"].map((t) => h("th", { scope: "col" }, t))),
    ),
    h("tbody", {}, ...rows),
  );
}

export function statusBadge(check: { paused: boolean; latestResult: CheckListItem["latestResult"] }): HTMLElement {
  if (check.paused) return h("span", { class: "badge paused" }, "Paused");
  if (!check.latestResult) return h("span", { class: "badge waiting" }, "Waiting");
  return check.latestResult.passed ? h("span", { class: "badge ok" }, "Passing") : h("span", { class: "badge fail" }, "Failing");
}
