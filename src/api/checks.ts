// User routes for checks. Every handler works ONLY on the caller's own checks:
// the userId always comes from the claims, and every store call includes it.
import { z } from "zod";
import { assertSafeTarget, UnresolvableHostError, UnsafeTargetError } from "../core/ssrf.js";
import { computeStats, uptimePercent } from "../core/stats.js";
import { effectiveLimits, monthKey, type Store } from "../core/store.js";
import { buildCheckFromTemplate, TEMPLATE_IDS } from "../core/templates.js";
import { CheckInputSchema, CheckSchema, type Check, type CheckInput, type Result } from "../core/types.js";
import { requireActiveUser } from "./auth.js";
import type { Context } from "./context.js";
import { ApiError, json, noContent, parseBody, readIntQuery, readableIssues, validate, type ApiResponse } from "./http.js";
import type { ApiRequest } from "./router.js";

const CHECK_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

// .strict() means unknown fields (e.g. "userId") are rejected with a 400 instead of silently ignored.
const CreateFromInputSchema = CheckInputSchema.strict();

const CreateFromTemplateSchema = z
  .object({
    templateId: z.enum(TEMPLATE_IDS),
    name: z.string(),
    url: z.string(),
    field: z.string().optional(),
    value: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
    intervalMinutes: CheckInputSchema.shape.intervalMinutes.optional(),
  })
  .strict();

const PatchSchema = z
  .object({
    name: CheckInputSchema.shape.name,
    url: CheckInputSchema.shape.url,
    rules: CheckInputSchema.shape.rules,
    intervalMinutes: CheckInputSchema.shape.intervalMinutes,
    paused: z.boolean(),
  })
  .partial()
  .strict()
  .refine((patch) => Object.keys(patch).length > 0, { message: "Send at least one field to change" });

// ---------- POST /checks ----------

export async function createCheck(req: ApiRequest, ctx: Context): Promise<ApiResponse> {
  const now = ctx.now();
  const user = await requireActiveUser(req.event, ctx.store, now);
  const input = readCreateBody(req);

  await assertUrlAllowed(input.url, ctx);

  const limit = effectiveLimits(user).maxChecks;
  const check: Check = {
    ...input,
    id: ctx.newId(),
    userId: user.userId,
    nextRunAt: now.toISOString(), // run in the next dispatch
    paused: false,
    createdAt: now.toISOString(),
  };
  // The store checks the limit and saves in ONE atomic step (a DynamoDB conditional write), so two
  // POSTs at the same moment cannot both become check number 10.
  if (!(await ctx.store.createCheck(check, limit))) {
    throw new ApiError(409, "check_limit_reached", `Check limit reached (${limit}). Ask an admin to raise it.`);
  }
  await ctx.store.incrementUsage(user.userId, monthKey(now), "checks");
  req.log.info("check created", { userId: user.userId, checkId: check.id });
  return json(201, { check });
}

/** The body is either a full CheckInput or { templateId, name, url, ... }. */
function readCreateBody(req: ApiRequest): CheckInput {
  const body = parseBody(req.event, z.record(z.string(), z.unknown()));
  if (!("templateId" in body)) return validate(body, CreateFromInputSchema);

  const { templateId, ...params } = validate(body, CreateFromTemplateSchema);
  try {
    return buildCheckFromTemplate(templateId, params);
  } catch (error) {
    if (error instanceof z.ZodError) throw new ApiError(400, "validation_error", readableIssues(error));
    if (error instanceof Error) throw new ApiError(400, "validation_error", error.message);
    throw error;
  }
}

/** SSRF check at save time, so the user hears about a bad URL now instead of in their first alert. */
async function assertUrlAllowed(url: string, ctx: Context): Promise<void> {
  try {
    await assertSafeTarget(url, ctx.allowPrivateTargets);
  } catch (error) {
    if (error instanceof UnsafeTargetError) throw new ApiError(400, "unsafe_url", error.message);
    if (error instanceof UnresolvableHostError) throw new ApiError(400, "unresolvable_url", error.message);
    throw error;
  }
}

// ---------- GET /checks ----------

export async function listChecks(req: ApiRequest, ctx: Context): Promise<ApiResponse> {
  const now = ctx.now();
  const user = await requireActiveUser(req.event, ctx.store, now);
  const checks = await ctx.store.listChecks(user.userId);
  const dayAgo = new Date(now.getTime() - DAY_MS);

  const items = [];
  for (const check of checks) {
    const [latest] = await ctx.store.listRecentResults(user.userId, check.id, 1);
    const lastDay = await ctx.store.listResults(user.userId, check.id, dayAgo, now);
    items.push({ ...check, latestResult: latest ? summary(latest) : null, uptimePercent24h: uptimePercent(lastDay) });
  }
  return json(200, { checks: items });
}

function summary(result: Result) {
  const { timestamp, passed, statusCode, responseMs, reason } = result;
  return { timestamp, passed, statusCode, responseMs, reason };
}

// ---------- GET / PATCH / DELETE /checks/{id} ----------

export async function getCheck(req: ApiRequest, ctx: Context): Promise<ApiResponse> {
  const user = await requireActiveUser(req.event, ctx.store, ctx.now());
  const check = await loadOwnCheck(ctx.store, user.userId, req.params["id"]);
  return json(200, { check });
}

export async function updateCheck(req: ApiRequest, ctx: Context): Promise<ApiResponse> {
  const user = await requireActiveUser(req.event, ctx.store, ctx.now());
  const check = await loadOwnCheck(ctx.store, user.userId, req.params["id"]);
  const patch = parseBody(req.event, PatchSchema);

  const updated = validate({ ...check, ...patch }, CheckSchema); // re-validate the whole check
  if (updated.url !== check.url) await assertUrlAllowed(updated.url, ctx);

  await ctx.store.putCheck(updated);
  req.log.info("check updated", { userId: user.userId, checkId: check.id, fields: Object.keys(patch) });
  return json(200, { check: updated });
}

export async function deleteCheck(req: ApiRequest, ctx: Context): Promise<ApiResponse> {
  const now = ctx.now();
  const user = await requireActiveUser(req.event, ctx.store, now);
  const check = await loadOwnCheck(ctx.store, user.userId, req.params["id"]);
  await ctx.store.deleteCheck(user.userId, check.id);
  await ctx.store.incrementUsage(user.userId, monthKey(now), "checks", -1);
  req.log.info("check deleted", { userId: user.userId, checkId: check.id });
  return noContent();
}

// ---------- GET /checks/{id}/results and /stats ----------

export async function listResults(req: ApiRequest, ctx: Context): Promise<ApiResponse> {
  const user = await requireActiveUser(req.event, ctx.store, ctx.now());
  const check = await loadOwnCheck(ctx.store, user.userId, req.params["id"]);
  const limit = readIntQuery(req.event, "limit", { defaultValue: 50, min: 1, max: 200, clampToMax: true });
  const results = await ctx.store.listRecentResults(user.userId, check.id, limit);
  return json(200, { checkId: check.id, limit, results });
}

export async function getStats(req: ApiRequest, ctx: Context): Promise<ApiResponse> {
  const now = ctx.now();
  const user = await requireActiveUser(req.event, ctx.store, now);
  const check = await loadOwnCheck(ctx.store, user.userId, req.params["id"]);
  const hours = readIntQuery(req.event, "hours", { defaultValue: 24, min: 1, max: 720 });
  const from = new Date(now.getTime() - hours * 60 * 60 * 1000);
  const results = await ctx.store.listResults(user.userId, check.id, from, now);
  return json(200, { hours, ...computeStats(results, check.id, from, now) });
}

// ---------- helpers ----------

/**
 * Tenant isolation: someone else's check and a check that does not exist give the SAME 404,
 * so nobody can find out which ids exist by trying them.
 */
async function loadOwnCheck(store: Store, userId: string, checkId: string | undefined): Promise<Check> {
  const check = checkId && CHECK_ID_PATTERN.test(checkId) ? await store.getCheck(userId, checkId) : undefined;
  if (!check) throw new ApiError(404, "check_not_found", "Check not found");
  return check;
}
