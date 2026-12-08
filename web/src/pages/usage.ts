// "Usage": how many checks and runs this month, compared with the account's limits.
import { loadInto, pageTitle, type App } from "../app.js";
import { h, replaceChildren } from "../dom.js";

export async function usagePage(app: App, view: HTMLElement): Promise<void> {
  const slot = h("div");
  replaceChildren(view, pageTitle("Usage"), slot);
  await loadInto(slot, async () => {
    const usage = await app.api.getMyUsage();
    return [
      h("p", {}, `Month: ${usage.month} (UTC). Limits are set by an admin.`),
      h(
        "dl",
        { class: "usage" },
        meterRow("usage-checks", "Checks", usage.checks, usage.limits.maxChecks),
        meterRow("usage-runs", "Runs this month", usage.runs, usage.limits.maxRunsPerMonth),
        h("div", {}, h("dt", {}, "Alert emails this month"), h("dd", {}, String(usage.alerts))),
      ),
    ];
  });
}

function meterRow(id: string, label: string, value: number, max: number): HTMLElement {
  return h(
    "div",
    {},
    h("dt", { id }, label),
    h(
      "dd",
      {},
      `${value} of ${max}`,
      // <meter> is read out as a gauge by screen readers; "high" turns it amber near the limit.
      h("meter", { min: 0, max, value: Math.min(value, max), high: Math.round(max * 0.8), "aria-labelledby": id }),
    ),
  );
}
