// Adapter between API Gateway's HTTP API and our Phase 2 API.
//
// Phase 2 handlers use the older "REST API" event shape (httpMethod, path, authorizer.claims).
// We deploy the cheaper, simpler "HTTP API", which sends "payload format 2.0" instead
// (requestContext.http.method, rawPath, authorizer.jwt.claims). This file translates one into
// the other, so none of the Phase 2 code had to change.
import { parseGroups } from "../api/auth.js";
import type { ApiHandler } from "../api/app.js";
import type { ApiEvent, ApiResponse } from "../api/http.js";

/** The parts of an HTTP API (payload 2.0) event that we use. */
export interface HttpApiEvent {
  rawPath: string;
  headers?: Record<string, string | undefined>;
  queryStringParameters?: Record<string, string | undefined>;
  body?: string;
  isBase64Encoded?: boolean;
  requestContext: {
    requestId: string;
    http: { method: string };
    /** Filled by the JWT authorizer after it has checked the Cognito token's signature and expiry. */
    authorizer?: { jwt?: { claims?: Record<string, unknown> } };
  };
}

/**
 * The verified token claims, or null when there are none.
 * Identity comes ONLY from here: never from headers such as x-dev-user, and DEV_AUTH is not read.
 *
 * Cognito groups: the token holds a JSON array, but the HTTP API passes claims on as strings, so
 * ["user","admin"] arrives as "[user admin]" (and one group as "[admin]"). We turn every shape into
 * a plain array, e.g. ["user", "admin"].
 */
export function claimsFromJwt(event: HttpApiEvent): Record<string, unknown> | null {
  const claims = event.requestContext.authorizer?.jwt?.claims;
  if (!claims) return null;
  return { ...claims, "cognito:groups": parseGroups(claims["cognito:groups"]) };
}

/** HTTP API event (2.0) -> the Phase 2 ApiEvent. */
export function toApiEvent(event: HttpApiEvent): ApiEvent {
  const claims = claimsFromJwt(event);
  const body = event.body === undefined ? null : event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body;
  return {
    httpMethod: event.requestContext.http.method,
    path: event.rawPath,
    pathParameters: null, // the Phase 2 router reads the path itself
    queryStringParameters: event.queryStringParameters ?? null,
    headers: event.headers ?? null,
    body,
    requestContext: { requestId: event.requestContext.requestId, authorizer: claims ? { claims } : null },
  };
}

/** Wraps the Phase 2 API as a Lambda handler. The response shape is the same for both formats. */
export function createLambdaHandler(api: ApiHandler): (event: HttpApiEvent) => Promise<ApiResponse> {
  return (event) => api(toApiEvent(event));
}
