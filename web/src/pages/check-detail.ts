// One check: its settings, uptime and response-time stats, and the most recent results
// (with the failure reason for every failed run).
import { errorMessage, loadInto, pageTitle, type App } from "../app.js";
import { h, link, replaceChildren, svg } from "../dom.js";
import { dateTime, ms, percent, relative, ruleText } from "../format.js";
import type { Check, Result, Stats } from "../types.js";
import { statusBadge } from "./dashboard.js";

const WINDOWS = [
  { hours: 24, label: "Last 24 hours" },
  { hours: 168, label: "Last 7 days" },
  { hours: 720, label: "Last 30 days" },
];

export async function checkDetailPage(app: App, view: HTMLElement, params: Record<string, string>): Promise<void> {
  const id = params["id"]!;
  replaceChildren(view, pageTitle("Check"), h("p", { class: "loading", role: "status" }, "Loading..."));

  let check: Check;
  let results: Result[];
  try {
    [check, results] = await Promise.all([app.api.getCheck(id), app.api.listResults(id, 50)]);
  } catch (error) {
    replaceChildren(view, pageTitle("Check"), errorMessage(error), h("p", {}, link("#/", "Back to my checks")));
    return;
  }

  const statsSlot = h("div", { class: "stats" });
  const windowSelect = h("select", { id: "stats-window" }, ...WINDOWS.map((w) => h("option", { value: w.hours }, w.label)));
  const loadStats = () => loadInto(statsSlot, async () => statsView(await app.api.getStats(id, Number(windowSelect.value))));
  windowSelect.addEventListener("change", () => void loadStats());

  const title = pageTitle(check.name);
  replaceChildren(
    view,
    h("p", { class: "crumbs" }, link("#/", "My checks")),
    h("div", { class: "page-head" }, title, link(`#/checks/${encodeURIComponent(check.id)}/edit`, "Edit", { class: "button secondary" })),
    h(
      "dl",
      { class: "facts" },
      h("dt", {}, "Status"),
      h("dd", {}, statusBadge({ paused: check.paused, latestResult: results[0] ?? null })),
      h("dt", {}, "URL"),
      h("dd", { class: "url" }, check.url),
      h("dt", {}, "Runs"),
      h("dd", {}, `Every ${check.intervalMinutes} minutes`, check.paused ? " (paused)" : `, next ${relative(check.nextRunAt)}`),
      h("dt", {}, "Rules"),
      h("dd", {}, h("ul", { class: "plain" }, ...check.rules.map((rule) => h("li", {}, ruleText(rule))))),
    ),
    h("section", { "aria-labelledby": "stats-title" },
      h("div", { class: "page-head" }, h("h2", { id: "stats-title" }, "Uptime and response time"),
        h("div", { class: "inline-field" }, h("label", { for: "stats-window" }, "Period"), windowSelect)),
      statsSlot,
    ),
    h("section", { "aria-labelledby": "results-title" }, h("h2", { id: "results-title" }, "Recent results"), resultsTable(results)),
  );
  title.focus();
  await loadStats();
}

function statsView(stats: Stats): Element[] {
  return [
    h(
      "dl",
      { class: "tiles" },
      tile("Uptime", percent(stats.uptimePercent)),
      tile("Average response", ms(stats.avgResponseMs)),
      tile("Runs", String(stats.total)),
      tile("Failed", String(stats.failed)),
    ),
    stats.series.length > 0 ? chart(stats) : h("p", {}, "No runs in this period yet."),
  ];
}

function tile(label: string, value: string): HTMLElement {
  return h("div", { class: "tile" }, h("dt", {}, label), h("dd", {}, value));
}

/** A simple bar chart: one bar per run (at most 120, older runs are sampled). Red = failed. */
function chart(stats: Stats): SVGElement {
  const points = sample(stats.series, 120);
  const max = Math.max(1, ...points.map((p) => p.responseMs ?? 0));
  const width = points.length * 10;
  const bars = points.map((p, i) => {
    const height = p.responseMs === null ? 100 : Math.max(2, Math.round((p.responseMs / max) * 100));
    return svg(
      "rect",
      { x: i * 10 + 1, y: 100 - height, width: 8, height, class: p.passed ? "bar ok" : "bar fail" },
      svg("title", {}, `${dateTime(p.timestamp)}: ${p.responseMs === null ? "no response" : `${p.responseMs} ms`}${p.passed ? "" : " (failed)"}`),
    );
  });
  return svg(
    "svg",
    {
      class: "chart",
      viewBox: `0 0 ${width} 100`,
      preserveAspectRatio: "none",
      role: "img",
      "aria-label": `Response times of ${stats.total} runs, slowest ${max} ms. Failed runs are red. Details are in the results table.`,
    },
    ...bars,
  );
}

function sample<T>(items: T[], max: number): T[] {
  if (items.length <= max) return items;
  const step = items.length / max;
  return Array.from({ length: max }, (_, i) => items[Math.floor(i * step)]!);
}

function resultsTable(results: Result[]): HTMLElement {
  if (results.length === 0) return h("p", {}, "No results yet. The first run happens within 5 minutes of creating the check.");
  return h(
    "table",
    { class: "responsive" },
    h("caption", { class: "visually-hidden" }, "Most recent results first"),
    h("thead", {}, h("tr", {}, ...["Time", "Result", "HTTP status", "Response time", "Reason", "Correlation ID"].map((t) => h("th", { scope: "col" }, t)))),
    h(
      "tbody",
      {},
      ...results.map((r) =>
        h(
          "tr",
          {},
          h("td", { "data-label": "Time" }, dateTime(r.timestamp)),
          h("td", { "data-label": "Result" }, h("span", { class: r.passed ? "badge ok" : "badge fail" }, r.passed ? "Passed" : "Failed")),
          h("td", { "data-label": "HTTP status" }, r.statusCode === null ? "no response" : String(r.statusCode)),
          h("td", { "data-label": "Response time" }, ms(r.responseMs)),
          h("td", { "data-label": "Reason", class: "reason" }, r.reason ?? ""),
          h("td", { "data-label": "Correlation ID", class: "mono" }, r.correlationId),
        ),
      ),
    ),
  );
}
