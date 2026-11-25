import { test, expect } from "@playwright/test";
import { CheckInputSchema, RuleSchema, resultExpiry } from "../src/core/types.js";

const validInput = {
  name: "Homepage",
  url: "https://example.com/health",
  rules: [{ type: "status-equals", status: 200 }],
  intervalMinutes: 5,
};

test.describe("types: validation", () => {
  test("accepts a valid check and defaults method to GET", () => {
    const parsed = CheckInputSchema.parse(validInput);
    expect(parsed.method).toBe("GET");
  });

  test("accepts each of the four rule types", () => {
    const rules = [
      { type: "status-equals", status: 200 },
      { type: "max-response-ms", ms: 500 },
      { type: "json-field-equals", path: "data.status", value: "up" },
      { type: "body-contains", text: "ok" },
    ];
    for (const rule of rules) expect(RuleSchema.safeParse(rule).success).toBe(true);
  });

  test("rejects 0 rules and more than 5 rules", () => {
    expect(CheckInputSchema.safeParse({ ...validInput, rules: [] }).success).toBe(false);
    const six = Array(6).fill({ type: "status-equals", status: 200 });
    expect(CheckInputSchema.safeParse({ ...validInput, rules: six }).success).toBe(false);
  });

  test("rejects intervals other than 5/10/15/30", () => {
    expect(CheckInputSchema.safeParse({ ...validInput, intervalMinutes: 7 }).success).toBe(false);
    expect(CheckInputSchema.safeParse({ ...validInput, intervalMinutes: 30 }).success).toBe(true);
  });

  test("rejects non-http URLs and methods other than GET", () => {
    expect(CheckInputSchema.safeParse({ ...validInput, url: "ftp://example.com" }).success).toBe(false);
    expect(CheckInputSchema.safeParse({ ...validInput, url: "not a url" }).success).toBe(false);
    expect(CheckInputSchema.safeParse({ ...validInput, method: "POST" }).success).toBe(false);
  });

  test("rejects an unknown rule type", () => {
    expect(RuleSchema.safeParse({ type: "header-equals", name: "x" }).success).toBe(false);
  });

  test("result expiry is 30 days later in Unix seconds", () => {
    const now = new Date("2026-11-01T00:00:00.000Z");
    expect(resultExpiry(now)).toBe(Date.parse("2026-12-01T00:00:00.000Z") / 1000);
  });
});
