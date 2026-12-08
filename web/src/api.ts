// Talks to our API Gateway. Every call sends the ID token as "Authorization: Bearer ...".
// A 401 gets ONE retry with a freshly refreshed token; if that fails the session is over.
import { SessionExpiredError, type Auth } from "./auth.js";
import type { AppConfig } from "./config.js";
import { ApiFailure, EXPIRED_MESSAGE, networkError, normaliseError } from "./errors.js";
import type { AdminUser, AdminUserPatch, Check, CheckInput, CheckListItem, Health, MyUsage, Result, Stats, Template, TemplateInput } from "./types.js";

export interface Api {
  listChecks(): Promise<CheckListItem[]>;
  getCheck(id: string): Promise<Check>;
  createCheck(input: CheckInput | TemplateInput): Promise<Check>;
  updateCheck(id: string, patch: Partial<CheckInput> & { paused?: boolean }): Promise<Check>;
  deleteCheck(id: string): Promise<void>;
  listResults(id: string, limit: number): Promise<Result[]>;
  getStats(id: string, hours: number): Promise<Stats>;
  listTemplates(): Promise<Template[]>;
  getMyUsage(): Promise<MyUsage>;
  adminListUsers(): Promise<AdminUser[]>;
  adminUpdateUser(userId: string, patch: AdminUserPatch): Promise<AdminUser>;
  adminHealth(): Promise<Health>;
}

export function createApi(config: AppConfig, auth: Auth, onSessionExpired: () => void): Api {
  async function send(method: string, path: string, token: string, body?: unknown): Promise<Response> {
    try {
      return await fetch(`${config.api_url}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      // fetch only throws when no HTTP answer arrived: offline, DNS, or the browser blocked it (CORS).
      throw new ApiFailure(networkError());
    }
  }

  function expired(): never {
    onSessionExpired();
    throw new ApiFailure({ status: 401, code: "session_expired", message: EXPIRED_MESSAGE });
  }

  async function token(refresh: boolean): Promise<string> {
    try {
      return refresh ? await auth.refresh() : await auth.getIdToken();
    } catch (error) {
      if (error instanceof SessionExpiredError) expired();
      throw new ApiFailure(networkError()); // e.g. Cognito unreachable during a refresh
    }
  }

  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    let response = await send(method, path, await token(false), body);
    if (response.status === 401) response = await send(method, path, await token(true), body);
    if (response.status === 401) expired();

    const parsed = await readBody(response);
    if (!response.ok) throw new ApiFailure(normaliseError(response.status, parsed));
    return parsed as T;
  }

  const id = (value: string) => encodeURIComponent(value);

  return {
    listChecks: async () => (await request<{ checks: CheckListItem[] }>("GET", "/checks")).checks,
    getCheck: async (checkId) => (await request<{ check: Check }>("GET", `/checks/${id(checkId)}`)).check,
    createCheck: async (input) => (await request<{ check: Check }>("POST", "/checks", input)).check,
    updateCheck: async (checkId, patch) => (await request<{ check: Check }>("PATCH", `/checks/${id(checkId)}`, patch)).check,
    deleteCheck: async (checkId) => {
      await request<null>("DELETE", `/checks/${id(checkId)}`);
    },
    listResults: async (checkId, limit) =>
      (await request<{ results: Result[] }>("GET", `/checks/${id(checkId)}/results?limit=${limit}`)).results,
    getStats: (checkId, hours) => request<Stats>("GET", `/checks/${id(checkId)}/stats?hours=${hours}`),
    listTemplates: async () => (await request<{ templates: Template[] }>("GET", "/templates")).templates,
    getMyUsage: () => request<MyUsage>("GET", "/me/usage"),
    adminListUsers: async () => (await request<{ users: AdminUser[] }>("GET", "/admin/users")).users,
    adminUpdateUser: async (userId, patch) =>
      (await request<{ user: AdminUser }>("PATCH", `/admin/users/${id(userId)}`, patch)).user,
    adminHealth: () => request<Health>("GET", "/admin/health"),
  };
}

/** JSON if possible, otherwise the text (or null for an empty body such as 204). */
async function readBody(response: Response): Promise<unknown> {
  const text = await response.text().catch(() => "");
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
