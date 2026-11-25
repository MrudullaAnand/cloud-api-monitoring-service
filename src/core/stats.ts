// Numbers for the dashboard, computed from stored results. Pure functions: no I/O.
import type { Result } from "./types.js";

export interface SeriesPoint {
  timestamp: string;
  responseMs: number | null; // null when there was no response (e.g. timeout)
  passed: boolean;
}

export interface CheckStats {
  checkId: string;
  from: string;
  to: string;
  total: number;
  passed: number;
  failed: number;
  uptimePercent: number | null; // null when there are no results yet
  avgResponseMs: number | null;
  series: SeriesPoint[];
}

/** Percentage of passed runs, rounded to 2 decimals. null if there are no runs. */
export function uptimePercent(results: Result[]): number | null {
  if (results.length === 0) return null;
  const passed = results.filter((r) => r.passed).length;
  return Math.round((passed / results.length) * 10_000) / 100;
}

/** One point per run, oldest first, ready to draw as a line chart. */
export function responseTimeSeries(results: Result[]): SeriesPoint[] {
  return [...results]
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
    .map((r) => ({ timestamp: r.timestamp, responseMs: r.responseMs, passed: r.passed }));
}

/** Stats for one check over a time window [from, to]. Results for other checks are ignored. */
export function computeStats(results: Result[], checkId: string, from: Date, to: Date): CheckStats {
  const inWindow = results.filter((r) => {
    const t = Date.parse(r.timestamp);
    return r.checkId === checkId && t >= from.getTime() && t <= to.getTime();
  });
  const timings = inWindow.map((r) => r.responseMs).filter((ms): ms is number => ms !== null);
  const passed = inWindow.filter((r) => r.passed).length;

  return {
    checkId,
    from: from.toISOString(),
    to: to.toISOString(),
    total: inWindow.length,
    passed,
    failed: inWindow.length - passed,
    uptimePercent: uptimePercent(inWindow),
    avgResponseMs: timings.length === 0 ? null : Math.round(timings.reduce((a, b) => a + b, 0) / timings.length),
    series: responseTimeSeries(inWindow),
  };
}
