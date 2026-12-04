// Admin routes. Admins manage ACCOUNTS (disable, limits) and see COUNTS.
// They never see another user's check names, URLs, rules or results: an admin is not a back door.
import { z } from "zod";
import { effectiveLimits, monthKey, type User } from "../core/store.js";
import { requireActiveAdmin } from "./auth.js";
import type { Context } from "./context.js";
import { ApiError, json, parseBody, type ApiResponse } from "./http.js";
import type { ApiRequest } from "./router.js";

// Upper bounds keep one account from blowing the free-tier budget by mistake.
export const MAX_CHECKS_OVERRIDE = 100;
export const MAX_RUNS_OVERRIDE = 100_000;

const UserPatchSchema = z
  .object({
    disabled: z.boolean(),
    // a number sets an override; null removes it (back to the default)
    maxChecks: z.number().int().positive().max(MAX_CHECKS_OVERRIDE).nullable(),
    maxRunsPerMonth: z.number().int().positive().max(MAX_RUNS_OVERRIDE).nullable(),
  })
  .partial()
  .strict()
  .refine((patch) => Object.keys(patch).length > 0, { message: "Send at least one field to change" });

// ---------- GET /admin/users ----------

export async function listUsers(req: ApiRequest, ctx: Context): Promise<ApiResponse> {
  const now = ctx.now();
  await requireActiveAdmin(req.event, ctx.store, now);
  const users = await ctx.store.listUsers();
  const items = [];
  for (const user of users) items.push(await adminView(user, ctx, monthKey(now)));
  return json(200, { users: items });
}

/** Account-level facts only: counts, flags and limits. No check details. */
async function adminView(user: User, ctx: Context, month: string) {
  const checks = await ctx.store.listChecks(user.userId);
  const usage = await ctx.store.getUsage(user.userId, month);
  return {
    userId: user.userId,
    email: user.email,
    disabled: user.disabled,
    checkCount: checks.length,
    runsThisMonth: usage.runs,
    alertsThisMonth: usage.alerts,
    limits: effectiveLimits(user),
    limitOverrides: user.limits ?? {},
  };
}

// ---------- PATCH /admin/users/{id} ----------

export async function updateUser(req: ApiRequest, ctx: Context): Promise<ApiResponse> {
  const now = ctx.now();
  const admin = await requireActiveAdmin(req.event, ctx.store, now);
  const userId = req.params["id"] ?? "";
  const user = await ctx.store.getUser(userId);
  if (!user) throw new ApiError(404, "user_not_found", "User not found");

  const patch = parseBody(req.event, UserPatchSchema);
  if (patch.disabled === true && userId === admin.userId) {
    throw new ApiError(400, "cannot_disable_self", "Admins cannot disable their own account");
  }

  const limits = { ...user.limits };
  if (patch.maxChecks !== undefined) setOrRemove(limits, "maxChecks", patch.maxChecks);
  if (patch.maxRunsPerMonth !== undefined) setOrRemove(limits, "maxRunsPerMonth", patch.maxRunsPerMonth);
  const updated: User = { ...user, disabled: patch.disabled ?? user.disabled, limits };

  await ctx.store.putUser(updated);
  req.log.info("user updated by admin", { adminId: admin.userId, userId, fields: Object.keys(patch) });
  return json(200, { user: await adminView(updated, ctx, monthKey(now)) });
}

function setOrRemove(limits: Partial<Record<"maxChecks" | "maxRunsPerMonth", number>>, key: "maxChecks" | "maxRunsPerMonth", value: number | null) {
  if (value === null) delete limits[key];
  else limits[key] = value;
}

// ---------- GET /admin/health ----------

export async function getHealth(req: ApiRequest, ctx: Context): Promise<ApiResponse> {
  const now = ctx.now();
  await requireActiveAdmin(req.event, ctx.store, now);
  const users = await ctx.store.listUsers();
  let checks = 0;
  for (const user of users) checks += (await ctx.store.listChecks(user.userId)).length;

  const runs = await ctx.store.countResultsSince(new Date(now.getTime() - 24 * 60 * 60 * 1000));
  const heartbeat = await ctx.store.getHeartbeat("dispatcher");

  return json(200, {
    users: users.length,
    checks,
    runsLast24h: runs.total,
    failuresLast24h: runs.failed,
    failureRatePercent: runs.total === 0 ? null : Math.round((runs.failed / runs.total) * 10_000) / 100,
    queueDepth: await ctx.queue.depth(),
    deadLetters: await ctx.queue.deadLetterCount(),
    lastDispatcherRun: heartbeat ? { at: heartbeat.at, ...heartbeat.details } : null,
  });
}

// ---------- GET /admin/usage ----------

export async function getUsage(req: ApiRequest, ctx: Context): Promise<ApiResponse> {
  const now = ctx.now();
  await requireActiveAdmin(req.event, ctx.store, now);
  const month = monthKey(now);
  const items = [];
  for (const user of await ctx.store.listUsers()) {
    const usage = await ctx.store.getUsage(user.userId, month);
    items.push({
      userId: user.userId,
      checksAddedThisMonth: usage.checks,
      runs: usage.runs,
      alerts: usage.alerts,
      limits: effectiveLimits(user),
    });
  }
  return json(200, { month, users: items });
}
