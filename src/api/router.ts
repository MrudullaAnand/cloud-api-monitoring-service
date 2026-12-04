// A tiny router: "GET /checks/{id}" + the event's method and path -> the right handler.
// It also turns errors into clean JSON responses, so handlers can simply throw ApiError.
import { randomUUID } from "node:crypto";
import type { Logger } from "../core/logger.js";
import { ApiError, errorResponse, type ApiEvent, type ApiResponse } from "./http.js";

export interface ApiRequest {
  event: ApiEvent;
  params: Record<string, string>; // values of {placeholders} in the route path
  requestId: string;
  log: Logger; // already includes requestId on every line
}

export type Handler = (req: ApiRequest) => Promise<ApiResponse>;

export interface Route {
  method: string;
  path: string; // e.g. "/checks/{id}/results"
  handler: Handler;
}

/** Returns the path parameters if the route path fits, otherwise null. */
export function matchPath(pattern: string, path: string): Record<string, string> | null {
  const want = splitPath(pattern);
  const got = splitPath(path);
  if (want.length !== got.length) return null;

  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i++) {
    const w = want[i]!;
    const g = got[i]!;
    if (w.startsWith("{") && w.endsWith("}")) {
      const value = safeDecode(g);
      if (value === null) return null;
      params[w.slice(1, -1)] = value;
    } else if (w !== g) {
      return null;
    }
  }
  return params;
}

export function createRouter(routes: Route[], logger: Logger) {
  return async function route(event: ApiEvent): Promise<ApiResponse> {
    const requestId = event.requestContext?.requestId ?? randomUUID();
    const log = logger.child({ requestId });
    const started = Date.now();
    const response = await dispatchToHandler(routes, event, requestId, log);

    log.info("request", { method: event.httpMethod, path: event.path, status: response.statusCode, ms: Date.now() - started });
    // The request id goes in a header (not the body) so a support question can quote it.
    return { ...response, headers: { ...response.headers, "x-request-id": requestId } };
  };
}

async function dispatchToHandler(routes: Route[], event: ApiEvent, requestId: string, log: Logger): Promise<ApiResponse> {
  const method = event.httpMethod.toUpperCase();
  let pathExists = false;

  for (const r of routes) {
    const params = matchPath(r.path, event.path);
    if (!params) continue;
    pathExists = true;
    if (r.method !== method) continue;

    try {
      return await r.handler({ event, params, requestId, log });
    } catch (error) {
      if (error instanceof ApiError) return errorResponse(error.statusCode, error.code, error.message);
      // Unexpected bug or outage: log the details, but never send them (or a stack trace) to the caller.
      log.error("unhandled error", { error, method, path: event.path });
      return errorResponse(500, "internal_error", `Something went wrong. Please quote request id ${requestId} if you report this.`);
    }
  }

  return pathExists
    ? errorResponse(405, "method_not_allowed", `${method} is not allowed on ${event.path}`)
    : errorResponse(404, "route_not_found", `No route for ${method} ${event.path}`);
}

function splitPath(path: string): string[] {
  return path.split("/").filter((part) => part.length > 0);
}

function safeDecode(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null; // broken %-encoding: treat as "no match"
  }
}
