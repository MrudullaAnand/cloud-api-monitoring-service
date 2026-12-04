// Small user routes that are not about one particular check.
import { effectiveLimits, monthKey } from "../core/store.js";
import { TEMPLATES } from "../core/templates.js";
import { requireActiveUser } from "./auth.js";
import type { Context } from "./context.js";
import { json, type ApiResponse } from "./http.js";
import type { ApiRequest } from "./router.js";

// GET /templates
export async function listTemplates(req: ApiRequest, ctx: Context): Promise<ApiResponse> {
  await requireActiveUser(req.event, ctx.store, ctx.now());
  return json(200, { templates: TEMPLATES });
}

// GET /me/usage
export async function getMyUsage(req: ApiRequest, ctx: Context): Promise<ApiResponse> {
  const now = ctx.now();
  const user = await requireActiveUser(req.event, ctx.store, now);
  const month = monthKey(now);
  const usage = await ctx.store.getUsage(user.userId, month);
  const checks = await ctx.store.listChecks(user.userId);
  return json(200, {
    month,
    checks: checks.length, // how many checks you have right now (what the limit is compared with)
    runs: usage.runs,
    alerts: usage.alerts,
    limits: effectiveLimits(user),
  });
}
