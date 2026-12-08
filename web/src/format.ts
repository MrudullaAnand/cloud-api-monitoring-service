// Small text helpers for dates, numbers and rules.
import type { Rule } from "./types.js";

export function dateTime(iso: string | null | undefined): string {
  if (!iso) return "-";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "-" : date.toLocaleString();
}

/** "in 3 min", "2 h ago" */
export function relative(iso: string, now = Date.now()): string {
  const diff = Date.parse(iso) - now;
  if (Number.isNaN(diff)) return "-";
  const minutes = Math.round(Math.abs(diff) / 60_000);
  const text = minutes < 1 ? "less than a minute" : minutes < 120 ? `${minutes} min` : `${Math.round(minutes / 60)} h`;
  return diff >= 0 ? `in ${text}` : `${text} ago`;
}

export function percent(value: number | null | undefined): string {
  return value === null || value === undefined ? "-" : `${value}%`;
}

export function ms(value: number | null | undefined): string {
  return value === null || value === undefined ? "-" : `${value} ms`;
}

export function ruleText(rule: Rule): string {
  switch (rule.type) {
    case "status-equals":
      return `Status is ${rule.status}`;
    case "max-response-ms":
      return `Responds in under ${rule.ms} ms`;
    case "json-field-equals":
      return `JSON field "${rule.path}" equals ${JSON.stringify(rule.value)}`;
    case "body-contains":
      return `Body contains "${rule.text}"`;
  }
}
