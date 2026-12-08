import { z } from "zod";

// ---------- Rules: what a "healthy" response looks like ----------

export const StatusEqualsRule = z.object({
  type: z.literal("status-equals"),
  status: z.number().int().min(100).max(599),
});

export const MaxResponseMsRule = z.object({
  type: z.literal("max-response-ms"),
  ms: z.number().int().positive().max(30_000),
});

export const JsonFieldEqualsRule = z.object({
  type: z.literal("json-field-equals"),
  /** Dot path into the JSON body, e.g. "data.status" or "items.0.id". */
  path: z.string().min(1).max(200),
  value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
});

export const BodyContainsRule = z.object({
  type: z.literal("body-contains"),
  text: z.string().min(1).max(500),
});

// "type" tells zod which of the four shapes to validate against.
export const RuleSchema = z.discriminatedUnion("type", [
  StatusEqualsRule,
  MaxResponseMsRule,
  JsonFieldEqualsRule,
  BodyContainsRule,
]);
export type Rule = z.infer<typeof RuleSchema>;

// ---------- Checks ----------

export const INTERVAL_MINUTES = [5, 10, 15, 30] as const;
export type IntervalMinutes = (typeof INTERVAL_MINUTES)[number];

/** What a user sends when creating a check. */
export const CheckInputSchema = z.object({
  name: z.string().trim().min(1).max(100),
  url: z.url({ protocol: /^https?$/ }).max(2048),
  method: z.literal("GET").default("GET"),
  rules: z.array(RuleSchema).min(1).max(5),
  intervalMinutes: z.union([z.literal(5), z.literal(10), z.literal(15), z.literal(30)]),
});
export type CheckInput = z.infer<typeof CheckInputSchema>;

/** A stored check: the user's input plus fields the system owns. */
export const CheckSchema = CheckInputSchema.extend({
  id: z.string().min(1),
  userId: z.string().min(1),
  nextRunAt: z.iso.datetime(),
  paused: z.boolean(),
  createdAt: z.iso.datetime(),
});
export type Check = z.infer<typeof CheckSchema>;

// ---------- Results ----------

export const RESULT_RETENTION_DAYS = 30;

export const ResultSchema = z.object({
  checkId: z.string().min(1),
  userId: z.string().min(1),
  timestamp: z.iso.datetime(),
  /** Slot of the job that produced this result. checkId + slot is the unique key, so a retried job overwrites. */
  slot: z.iso.datetime(),
  passed: z.boolean(),
  /** null when no HTTP response arrived (timeout, DNS error, blocked target). */
  statusCode: z.number().int().nullable(),
  responseMs: z.number().int().nonnegative().nullable(),
  /** Plain-language explanation of the failure; null when the check passed. */
  reason: z.string().nullable(),
  correlationId: z.string().min(1),
  /** Unix time in SECONDS, because that is the format DynamoDB TTL expects. */
  expiresAt: z.number().int(),
});
export type Result = z.infer<typeof ResultSchema>;

/** 30 days after the given time, as Unix seconds. */
export function resultExpiry(timestamp: Date): number {
  const ms = timestamp.getTime() + RESULT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  return Math.floor(ms / 1000);
}

// ---------- Jobs (queue messages) ----------

export const JobSchema = z.object({
  checkId: z.string().min(1),
  userId: z.string().min(1),
  correlationId: z.string().min(1),
  /** One id per dispatcher run, shared by every job that run queued. Optional: older messages lack it. */
  dispatchId: z.string().min(1).optional(),
  /** Start of the 5-minute time slot this job belongs to, e.g. "2026-11-25T10:05:00.000Z". */
  slot: z.iso.datetime(),
});
export type Job = z.infer<typeof JobSchema>;
