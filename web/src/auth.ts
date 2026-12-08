// Sign-in with Cognito using SRP (Secure Remote Password): the browser proves it knows the
// password without ever sending it. amazon-cognito-identity-js does the maths and the calls to
// https://cognito-idp.<region>.amazonaws.com. Tokens live in sessionStorage: they disappear when
// the tab closes, and other tabs/sites cannot read them.
import {
  AuthenticationDetails,
  CognitoUser,
  CognitoUserPool,
  type CognitoUserSession,
  type ICognitoStorage,
} from "amazon-cognito-identity-js";
import type { AppConfig } from "./config.js";
import { SLOW_DOWN_MESSAGE } from "./errors.js";

export interface SignedInUser {
  email: string;
  groups: string[];
  isAdmin: boolean;
}

export type SignInResult =
  | { status: "signed-in" }
  // Users created with a temporary password must choose a new one first.
  | { status: "new-password-required"; complete: (newPassword: string) => Promise<void> };

/** Thrown when there is no usable session any more (refresh token expired or revoked). */
export class SessionExpiredError extends Error {}

/** A sign-in problem with a message that is safe to show. */
export class SignInError extends Error {}

export interface Auth {
  currentUser(): SignedInUser | null;
  signIn(email: string, password: string): Promise<SignInResult>;
  /** A valid ID token; refreshes it first if it has expired. */
  getIdToken(): Promise<string>;
  /** Always asks Cognito for a fresh ID token (used after a 401). */
  refresh(): Promise<string>;
  signOut(): void;
}

export function createAuth(config: AppConfig, storage: Storage = window.sessionStorage): Auth {
  const pool = new CognitoUserPool({
    UserPoolId: config.user_pool_id,
    ClientId: config.app_client_id,
    Storage: storage as ICognitoStorage,
  });

  function storedUser(): CognitoUser | null {
    return pool.getCurrentUser();
  }

  function getSession(user: CognitoUser): Promise<CognitoUserSession> {
    return new Promise((resolve, reject) => {
      // getSession uses the refresh token by itself when the ID token has expired.
      user.getSession((error: Error | null, session: CognitoUserSession | null) => {
        if (error || !session || !session.isValid()) reject(new SessionExpiredError("session expired"));
        else resolve(session);
      });
    });
  }

  return {
    currentUser() {
      const user = storedUser();
      if (!user) return null;
      const prefix = `CognitoIdentityServiceProvider.${config.app_client_id}.${user.getUsername()}`;
      const idToken = storage.getItem(`${prefix}.idToken`);
      const hasRefresh = storage.getItem(`${prefix}.refreshToken`);
      if (!idToken || !hasRefresh) return null;
      return userFromIdToken(idToken);
    },

    signIn(email, password) {
      const user = new CognitoUser({ Username: email.trim(), Pool: pool, Storage: storage as ICognitoStorage });
      const details = new AuthenticationDetails({ Username: email.trim(), Password: password });
      return new Promise<SignInResult>((resolve, reject) => {
        const callbacks = {
          onSuccess: () => resolve({ status: "signed-in" as const }),
          onFailure: (error: unknown) => reject(new SignInError(signInMessage(error))),
          newPasswordRequired: () =>
            resolve({
              status: "new-password-required",
              complete: (newPassword: string) =>
                new Promise<void>((done, fail) => {
                  user.completeNewPasswordChallenge(newPassword, {}, {
                    onSuccess: () => done(),
                    onFailure: (error: unknown) => fail(new SignInError(signInMessage(error))),
                  });
                }),
            }),
        };
        user.authenticateUser(details, callbacks);
      });
    },

    async getIdToken() {
      const user = storedUser();
      if (!user) throw new SessionExpiredError("not signed in");
      const session = await getSession(user);
      return session.getIdToken().getJwtToken();
    },

    async refresh() {
      const user = storedUser();
      if (!user) throw new SessionExpiredError("not signed in");
      const session = await getSession(user);
      return new Promise<string>((resolve, reject) => {
        user.refreshSession(session.getRefreshToken(), (error: Error | null, fresh: CognitoUserSession | null) => {
          if (error || !fresh) reject(new SessionExpiredError("refresh failed"));
          else resolve(fresh.getIdToken().getJwtToken());
        });
      });
    },

    signOut() {
      const user = storedUser();
      // signOut() also asks Cognito to revoke the refresh token; we do not wait for the answer.
      if (user) user.signOut(() => undefined);
      storage.clear();
    },
  };
}

/** Reads email and groups from the ID token. Display only: the API checks the token itself. */
export function userFromIdToken(idToken: string): SignedInUser | null {
  try {
    const payload = JSON.parse(base64UrlDecode(idToken.split(".")[1] ?? "")) as Record<string, unknown>;
    const groupsClaim = payload["cognito:groups"];
    const groups = Array.isArray(groupsClaim) ? groupsClaim.filter((g): g is string => typeof g === "string") : [];
    const email = typeof payload["email"] === "string" ? payload["email"] : "";
    return { email, groups, isAdmin: groups.includes("admin") };
  } catch {
    return null;
  }
}

function base64UrlDecode(part: string): string {
  const base64 = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function signInMessage(error: unknown): string {
  const code = typeof error === "object" && error !== null ? String((error as { code?: unknown; name?: unknown }).code ?? (error as { name?: unknown }).name ?? "") : "";
  switch (code) {
    case "NotAuthorizedException":
    case "UserNotFoundException":
      return "Wrong email or password.";
    case "PasswordResetRequiredException":
      return "You must reset your password first. Ask an admin for help.";
    case "UserNotConfirmedException":
      return "Your account is not confirmed yet. Ask an admin for help.";
    case "InvalidPasswordException":
      return "That password does not meet the rules: at least 12 characters with upper case, lower case and a digit.";
    case "TooManyRequestsException":
    case "LimitExceededException":
      return SLOW_DOWN_MESSAGE;
    case "NetworkError":
    case "TypeError":
      return "Cannot reach the sign-in service. Check your connection and try again.";
    default:
      return "Sign-in failed. Please try again.";
  }
}
