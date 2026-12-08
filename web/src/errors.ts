// ONE place that understands every error body the browser can get back:
//   our API:      { "error": { "code": "check_not_found", "message": "Check not found" } }
//   API Gateway:  { "message": "Unauthorized" }   (401 bad token, 404 unknown route, 429 throttled, 5xx)
//   anything else (HTML from a proxy, empty body) and network failures (offline, CORS refused).

export interface NormalisedError {
  status: number; // 0 = no HTTP response at all
  code: string;
  message: string; // safe to show to the user (always rendered as text)
}

export class ApiFailure extends Error {
  readonly status: number;
  readonly code: string;
  constructor(error: NormalisedError) {
    super(error.message);
    this.name = "ApiFailure";
    this.status = error.status;
    this.code = error.code;
  }
}

export const SLOW_DOWN_MESSAGE = "Slow down: too many requests. Wait a few seconds and try again.";
export const NETWORK_MESSAGE = "Cannot reach the server. Check your connection and try again.";
export const EXPIRED_MESSAGE = "Your session has expired. Please sign in again.";

export function normaliseError(status: number, body: unknown): NormalisedError {
  const ours = readOurShape(body);
  if (ours) return { status, code: ours.code, message: friendlyForOurCode(status, ours.code, ours.message) };

  const gatewayMessage = readGatewayShape(body);
  return { status, code: codeForStatus(status), message: friendlyForStatus(status, gatewayMessage) };
}

export function networkError(): NormalisedError {
  return { status: 0, code: "network_error", message: NETWORK_MESSAGE };
}

function readOurShape(body: unknown): { code: string; message: string } | null {
  if (typeof body !== "object" || body === null || !("error" in body)) return null;
  const error = (body as { error: unknown }).error;
  if (typeof error !== "object" || error === null) return null;
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (typeof code !== "string" || typeof message !== "string") return null;
  return { code, message };
}

function readGatewayShape(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const message = (body as { message?: unknown }).message;
  return typeof message === "string" ? message : null;
}

function friendlyForOurCode(status: number, code: string, message: string): string {
  if (status === 429) return SLOW_DOWN_MESSAGE;
  if (code === "check_not_found") return "Check not found. It may have been deleted.";
  // Our own messages are written for people already (e.g. "Check limit reached (10). Ask an admin...").
  return message;
}

function codeForStatus(status: number): string {
  if (status === 400) return "bad_request";
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 429) return "too_many_requests";
  if (status >= 500) return "server_error";
  return `http_${status}`;
}

function friendlyForStatus(status: number, gatewayMessage: string | null): string {
  if (status === 401) return EXPIRED_MESSAGE;
  if (status === 403) return "You do not have access to this.";
  if (status === 404) return "Not found.";
  if (status === 429) return SLOW_DOWN_MESSAGE;
  if (status === 503 || status === 504) return "The server is busy or took too long. Try again in a moment.";
  if (status >= 500) return "Something went wrong on the server. Try again in a moment.";
  return gatewayMessage ? `Request failed: ${gatewayMessage}` : `Request failed (HTTP ${status}).`;
}

/**
 * Our 400 messages look like "name: Too small; rules.0.status: Too big".
 * Returns { name: "Too small", "rules.0.status": "Too big" }; text without a field goes under "".
 */
export function fieldErrors(error: ApiFailure): Record<string, string> {
  if (error.code === "unsafe_url" || error.code === "unresolvable_url") return { url: error.message };
  if (error.code !== "validation_error") return { "": error.message };
  const result: Record<string, string> = {};
  for (const part of error.message.split("; ")) {
    const colon = part.indexOf(": ");
    const field = colon > 0 ? part.slice(0, colon) : "";
    const text = colon > 0 ? part.slice(colon + 2) : part;
    const key = field === "body" ? "" : field;
    result[key] = result[key] ? `${result[key]}; ${text}` : text;
  }
  return result;
}
