// Admin "Health": is the system working? Queue depth, dead letters, last dispatcher run.
import { loadInto, message, pageTitle, type App } from "../app.js";
import { button, h, replaceChildren } from "../dom.js";
import { dateTime, percent, relative } from "../format.js";
import type { Health } from "../types.js";

// The dispatcher runs every 5 minutes; much older than that means the timer is off or failing.
const STALE_MINUTES = 15;

export async function adminHealthPage(app: App, view: HTMLElement): Promise<void> {
  const slot = h("div");
  const load = () => loadInto(slot, async () => healthView(await app.api.adminHealth()));
  replaceChildren(view, h("div", { class: "page-head" }, pageTitle("System health"), button("Refresh", () => void load(), { class: "secondary" })), slot);
  await load();
}

function healthView(health: Health): HTMLElement[] {
  const last = health.lastDispatcherRun;
  const lastAt = last ? Date.parse(last.at) : Number.NaN;
  const stale = !last || Number.isNaN(lastAt) || Date.now() - lastAt > STALE_MINUTES * 60_000;
  const details = last ? Object.entries(last).filter(([key]) => key !== "at") : [];

  return [
    health.deadLetters > 0
      ? message(`${health.deadLetters} job(s) are in the dead-letter queue. Look at the runner logs in CloudWatch.`, "error")
      : null,
    stale ? message(`The dispatcher has not run in the last ${STALE_MINUTES} minutes. Is the schedule enabled?`, "error") : null,
    h(
      "dl",
      { class: "tiles" },
      tile("Queue depth", String(health.queueDepth)),
      tile("Dead letters", String(health.deadLetters)),
      tile("Runs (24 h)", String(health.runsLast24h)),
      tile("Failures (24 h)", `${health.failuresLast24h} (${percent(health.failureRatePercent)})`),
      tile("Accounts", String(health.users)),
      tile("Checks", String(health.checks)),
    ),
    h("h2", {}, "Last dispatcher run"),
    last
      ? h(
          "dl",
          { class: "facts" },
          h("dt", {}, "At"),
          h("dd", {}, `${dateTime(last.at)} (${relative(last.at)})`),
          ...details.flatMap(([key, value]) => [h("dt", {}, key), h("dd", { class: "mono" }, typeof value === "string" ? value : JSON.stringify(value))]),
        )
      : h("p", {}, "The dispatcher has never run."),
  ].filter((x): x is HTMLElement => x !== null);
}

function tile(label: string, value: string): HTMLElement {
  return h("div", { class: "tile" }, h("dt", {}, label), h("dd", {}, value));
}
