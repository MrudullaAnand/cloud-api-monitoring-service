// The request/response shapes of an API Gateway "proxy" integration, plus small helpers.
// Phase 3 deploys these handlers unchanged: API Gateway builds the event, Lambda returns the response.
import type { z } from "zod";

/** The parts of an API Gateway (REST, proxy) event that we use. */
export interface ApiEvent {
  httpMethod: string;
  path: string;
  pathParameters?: Record<string, string | undefined> | null;
  queryStringParameters?: Record<string, string | undefined> | null;
  headers?: Record<string, string | undefined> | null;
  body: string | null;
  requestContext?: {
    requestId?: string;
    /** Filled by the Cognito authorizer in AWS, or by the dev server locally. */
    authorizer?: { claims?: Record<string, unknown> } | null;
  };
}

export interface ApiResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

/** Throw this from a handler to send a clean error response: { error: { code, message } }. */
export class ApiError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export function json(statusCode: number, body: unknown): ApiResponse {
  return { statusCode, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

export function noContent(): ApiResponse {
  return { statusCode: 204, headers: {}, body: "" };
}

export function errorResponse(statusCode: number, code: string, message: string): ApiResponse {
  return json(statusCode, { error: { code, message } });
}

/** Parses the JSON body and validates it. Any problem becomes a 400 with a readable message. */
export function parseBody<T>(event: ApiEvent, schema: z.ZodType<T>): T {
  let raw: unknown;
  try {
    raw = JSON.parse(event.body ?? "");
  } catch {
    throw new ApiError(400, "invalid_json", "Request body must be valid JSON");
  }
  return validate(raw, schema);
}

export function validate<T>(raw: unknown, schema: z.ZodType<T>): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new ApiError(400, "validation_error", readableIssues(parsed.error));
  return parsed.data;
}

/** zod error -> "rules.0.status: Too big: expected number to be <=599; name: Required" */
export function readableIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const where = issue.path.length > 0 ? issue.path.join(".") : "body";
      return `${where}: ${issue.message}`;
    })
    .join("; ");
}

/**
 * Reads a whole-number query parameter like ?limit=20.
 * Missing -> defaultValue. Not a whole number or below min -> 400.
 * Above max -> 400, or cut down to max when clampToMax is true.
 */
export function readIntQuery(
  event: ApiEvent,
  name: string,
  rules: { defaultValue: number; min: number; max: number; clampToMax?: boolean },
): number {
  const raw = event.queryStringParameters?.[name];
  if (raw === undefined || raw === "") return rules.defaultValue;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < rules.min) {
    throw new ApiError(400, "validation_error", `${name} must be a whole number of at least ${rules.min}`);
  }
  if (value > rules.max) {
    if (rules.clampToMax) return rules.max;
    throw new ApiError(400, "validation_error", `${name} must be at most ${rules.max}`);
  }
  return value;
}
