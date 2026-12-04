// Who is calling? The answer comes ONLY from the claims that the authorizer put on the event
// (Cognito in AWS, the dev server locally). Never from the body, query string or path.
import { ApiError, type ApiEvent } from "./http.js";
import type { Store, User } from "../core/store.js";

export interface Caller {
  userId: string; // Cognito "sub"
  email: string;
  groups: string[];
  isAdmin: boolean;
}

// No "#" allowed: the store uses "#" to join keys (userId#checkId), so a "#" could confuse them.
const USER_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Reads and checks the claims. Missing or malformed -> 401. */
export function readCaller(event: ApiEvent): Caller {
  const claims = event.requestContext?.authorizer?.claims;
  const sub = claims?.["sub"];
  const email = claims?.["email"];
  if (typeof sub !== "string" || !USER_ID_PATTERN.test(sub) || typeof email !== "string" || !EMAIL_PATTERN.test(email)) {
    throw new ApiError(401, "unauthorized", "Sign in required");
  }
  const groups = parseGroups(claims?.["cognito:groups"]);
  return { userId: sub, email, groups, isAdmin: groups.includes("admin") };
}

/**
 * Cognito groups arrive in different shapes depending on the API Gateway type:
 * ["admin","user"] (array), "admin,user", or "[admin user]". Accept all three.
 */
export function parseGroups(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((g): g is string => typeof g === "string");
  if (typeof raw !== "string") return [];
  return raw
    .replace(/^\[|\]$/g, "")
    .split(/[\s,]+/)
    .filter((g) => g.length > 0);
}

/** Any signed-in member of the "user" or "admin" group. */
export function requireUser(event: ApiEvent): Caller {
  const caller = readCaller(event);
  if (!caller.isAdmin && !caller.groups.includes("user")) {
    throw new ApiError(403, "forbidden", "Your account is not allowed to use this API");
  }
  return caller;
}

/** Only members of the "admin" group. */
export function requireAdmin(event: ApiEvent): Caller {
  const caller = readCaller(event);
  if (!caller.isAdmin) throw new ApiError(403, "forbidden", "Admin access required");
  return caller;
}

/**
 * Loads the caller's user record, creating it on their first request (in AWS the user exists in
 * Cognito before our table has heard of them). A disabled account gets 403 on every route.
 */
export async function ensureActiveAccount(caller: Caller, store: Store, now: Date): Promise<User> {
  let user = await store.getUser(caller.userId);
  if (!user) {
    user = { userId: caller.userId, email: caller.email, disabled: false, createdAt: now.toISOString() };
    await store.putUser(user);
  }
  if (user.disabled) throw new ApiError(403, "account_disabled", "Your account is disabled. Contact an admin.");
  return user;
}

/** The usual first line of a user route: valid claims, right group, account not disabled. */
export async function requireActiveUser(event: ApiEvent, store: Store, now: Date): Promise<User> {
  return ensureActiveAccount(requireUser(event), store, now);
}

/** The usual first line of an admin route. */
export async function requireActiveAdmin(event: ApiEvent, store: Store, now: Date): Promise<User> {
  return ensureActiveAccount(requireAdmin(event), store, now);
}
