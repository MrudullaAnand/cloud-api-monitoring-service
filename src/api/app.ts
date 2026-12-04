// The whole API as ONE function: event in, response out.
// Phase 3: the API Lambda will be `export const handler = createApi({ store: dynamoStore, queue: sqsQueue, ... })`.
import * as admin from "./admin.js";
import * as checks from "./checks.js";
import { resolveDeps, type ApiDeps, type Context } from "./context.js";
import type { ApiEvent, ApiResponse } from "./http.js";
import * as me from "./me.js";
import { createRouter, type ApiRequest, type Route } from "./router.js";

export type ApiHandler = (event: ApiEvent) => Promise<ApiResponse>;

type ContextHandler = (req: ApiRequest, ctx: Context) => Promise<ApiResponse>;

export function createApi(deps: ApiDeps): ApiHandler {
  const ctx = resolveDeps(deps);
  const route = (method: string, path: string, handler: ContextHandler): Route => ({
    method,
    path,
    handler: (req) => handler(req, ctx),
  });

  const routes: Route[] = [
    // user routes (own data only)
    route("GET", "/templates", me.listTemplates),
    route("GET", "/me/usage", me.getMyUsage),
    route("POST", "/checks", checks.createCheck),
    route("GET", "/checks", checks.listChecks),
    route("GET", "/checks/{id}", checks.getCheck),
    route("PATCH", "/checks/{id}", checks.updateCheck),
    route("DELETE", "/checks/{id}", checks.deleteCheck),
    route("GET", "/checks/{id}/results", checks.listResults),
    route("GET", "/checks/{id}/stats", checks.getStats),

    // admin routes (counts, flags and limits only)
    route("GET", "/admin/users", admin.listUsers),
    route("PATCH", "/admin/users/{id}", admin.updateUser),
    route("GET", "/admin/health", admin.getHealth),
    route("GET", "/admin/usage", admin.getUsage),
  ];

  return createRouter(routes, ctx.logger);
}
