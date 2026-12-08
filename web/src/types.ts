// The JSON shapes the API sends (see src/core/types.ts and src/api/*.ts on the server side).
// Kept separate on purpose: the browser bundle must not pull in server code.

export type Rule =
  | { type: "status-equals"; status: number }
  | { type: "max-response-ms"; ms: number }
  | { type: "json-field-equals"; path: string; value: string | number | boolean | null }
  | { type: "body-contains"; text: string };

export const INTERVALS = [5, 10, 15, 30] as const;

export interface CheckInput {
  name: string;
  url: string;
  rules: Rule[];
  intervalMinutes: number;
}

export interface Check extends CheckInput {
  id: string;
  method: "GET";
  nextRunAt: string;
  paused: boolean;
  createdAt: string;
}

export interface ResultSummary {
  timestamp: string;
  passed: boolean;
  statusCode: number | null;
  responseMs: number | null;
  reason: string | null;
}

export interface CheckListItem extends Check {
  latestResult: ResultSummary | null;
  uptimePercent24h: number | null;
}

export interface Result extends ResultSummary {
  checkId: string;
  slot: string;
  correlationId: string;
}

export interface Stats {
  hours: number;
  from: string;
  to: string;
  total: number;
  passed: number;
  failed: number;
  uptimePercent: number | null;
  avgResponseMs: number | null;
  series: { timestamp: string; responseMs: number | null; passed: boolean }[];
}

export interface Template {
  id: string;
  title: string;
  description: string;
  needsJsonField: boolean;
}

export interface TemplateInput {
  templateId: string;
  name: string;
  url: string;
  intervalMinutes: number;
  field?: string;
  value?: string | number | boolean | null;
}

export interface Limits {
  maxChecks: number;
  maxRunsPerMonth: number;
}

export interface MyUsage {
  month: string;
  checks: number;
  runs: number;
  alerts: number;
  limits: Limits;
}

export interface AdminUser {
  userId: string;
  email: string;
  disabled: boolean;
  checkCount: number;
  runsThisMonth: number;
  alertsThisMonth: number;
  limits: Limits;
  limitOverrides: Partial<Limits>;
}

export interface AdminUserPatch {
  disabled?: boolean;
  maxChecks?: number | null;
  maxRunsPerMonth?: number | null;
}

export interface Health {
  users: number;
  checks: number;
  runsLast24h: number;
  failuresLast24h: number;
  failureRatePercent: number | null;
  queueDepth: number;
  deadLetters: number;
  lastDispatcherRun: ({ at: string } & Record<string, unknown>) | null;
}
