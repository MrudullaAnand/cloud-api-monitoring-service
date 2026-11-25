import { test, expect } from "@playwright/test";
import { computeStats, responseTimeSeries, uptimePercent } from "../src/core/stats.js";
import { buildCheckFromTemplate, TEMPLATES, type TemplateId } from "../src/core/templates.js";
import { makeResult } from "./helpers.js";

test.describe("stats", () => {
  const results = [
    makeResult({ timestamp: "2026-11-25T10:10:00.000Z", responseMs: 300 }),
    makeResult({ timestamp: "2026-11-25T10:00:00.000Z", responseMs: 100 }),
    makeResult({ timestamp: "2026-11-25T10:05:00.000Z", passed: false, statusCode: null, responseMs: null, reason: "timeout" }),
    makeResult({ timestamp: "2026-11-25T10:15:00.000Z", responseMs: 200 }),
    makeResult({ timestamp: "2026-11-24T09:00:00.000Z", responseMs: 999 }), // outside window
    makeResult({ checkId: "other", timestamp: "2026-11-25T10:00:00.000Z", passed: false }), // other check
  ];
  const from = new Date("2026-11-25T00:00:00.000Z");
  const to = new Date("2026-11-25T23:59:59.000Z");

  test("uptime is the share of passed runs", () => {
    expect(uptimePercent([])).toBeNull();
    expect(uptimePercent(results.slice(0, 4))).toBe(75);
    expect(uptimePercent([makeResult(), makeResult(), makeResult({ passed: false })])).toBe(66.67);
  });

  test("series is sorted oldest first and keeps failed points", () => {
    const series = responseTimeSeries(results.slice(0, 4));
    expect(series.map((p) => p.responseMs)).toEqual([100, null, 300, 200]);
  });

  test("computeStats only uses this check's results inside the window", () => {
    const stats = computeStats(results, "check-1", from, to);
    expect(stats).toMatchObject({ total: 4, passed: 3, failed: 1, uptimePercent: 75, avgResponseMs: 200 });
    expect(stats.series).toHaveLength(4);
  });

  test("computeStats with no results returns nulls, not NaN", () => {
    const stats = computeStats([], "check-1", from, to);
    expect(stats).toMatchObject({ total: 0, uptimePercent: null, avgResponseMs: null, series: [] });
  });
});

test.describe("templates", () => {
  const base = { name: "My API", url: "https://api.example.com/health" };

  test("there are exactly the four planned templates", () => {
    expect(TEMPLATES.map((t) => t.id)).toEqual(["health-check", "json-field-equals", "fast-response", "auth-endpoint"]);
  });

  test("health check = status 200 and under 500 ms", () => {
    expect(buildCheckFromTemplate("health-check", base).rules).toEqual([
      { type: "status-equals", status: 200 },
      { type: "max-response-ms", ms: 500 },
    ]);
  });

  test("fast response = under 1 second", () => {
    expect(buildCheckFromTemplate("fast-response", base).rules).toEqual([{ type: "max-response-ms", ms: 1000 }]);
  });

  test("auth endpoint = status 401 without a token", () => {
    expect(buildCheckFromTemplate("auth-endpoint", base).rules).toEqual([{ type: "status-equals", status: 401 }]);
  });

  test("JSON field template uses the given field and value", () => {
    const input = buildCheckFromTemplate("json-field-equals", { ...base, field: "data.status", value: "up" });
    expect(input.rules).toContainEqual({ type: "json-field-equals", path: "data.status", value: "up" });
  });

  test("JSON field template without a field is rejected", () => {
    expect(() => buildCheckFromTemplate("json-field-equals", base)).toThrow(/needs a field/);
  });

  test("templates default to every 5 minutes and validate the URL", () => {
    expect(buildCheckFromTemplate("health-check", base).intervalMinutes).toBe(5);
    expect(() => buildCheckFromTemplate("health-check", { ...base, url: "ftp://x" })).toThrow();
    expect(() => buildCheckFromTemplate("nope" as TemplateId, base)).toThrow(/Unknown template/);
  });
});
