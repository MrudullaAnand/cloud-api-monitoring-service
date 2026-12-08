// Runs ONE check: calls the URL safely, then evaluates the rules.
// This is the code inside the runner Lambda.
//
// DNS pinning: for every hop we look the host name up ONCE, check that address (SSRF guard), and
// then connect to exactly that address. The URL, the Host header and the TLS server name (SNI) stay
// the host name, so HTTPS certificates are still checked against the real name.
import type { LookupAddress } from "node:dns";
import { Agent, fetch, type Response } from "undici";
import { resolveSafeTarget, UnsafeTargetError, type Resolver, type SafeTarget } from "./ssrf.js";
import type { Check, Rule } from "./types.js";

export interface RunOptions {
  timeoutMs?: number; // whole run, including redirects and reading the body
  maxBytes?: number;
  maxRedirects?: number;
  allowPrivate?: boolean; // tests only
  resolve?: Resolver; // tests only: replaces the DNS lookup
}

export interface RunOutcome {
  passed: boolean;
  statusCode: number | null;
  responseMs: number | null;
  reason: string | null;
}

export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_BYTES = 1024 * 1024; // 1 MB
export const DEFAULT_MAX_REDIRECTS = 5;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

class ResponseTooLargeError extends Error {}

export async function runCheck(
  check: Pick<Check, "url" | "method" | "rules">,
  options: RunOptions = {},
): Promise<RunOutcome> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const signal = AbortSignal.timeout(timeoutMs);
  const started = performance.now();
  let statusCode: number | null = null;
  // host name -> the address we checked. The agent's lookup answers ONLY from this map.
  const pins = new Map<string, SafeTarget>();
  const agent = new Agent({ connect: { lookup: pinnedLookup(pins) } });
  const hop: Hop = { pins, agent, resolve: options.resolve, allowPrivate: options.allowPrivate ?? false };

  try {
    const response = await fetchFollowingRedirects(check, signal, maxRedirects, hop);
    statusCode = response.status;
    const body = await readBodyLimited(response, maxBytes);
    const responseMs = Math.round(performance.now() - started);
    const failures = evaluateRules(check.rules, { statusCode, responseMs, body });
    return {
      passed: failures.length === 0,
      statusCode,
      responseMs,
      reason: failures.length === 0 ? null : failures.join("; "),
    };
  } catch (err) {
    const reason = describeError(err, signal.aborted, timeoutMs, maxBytes);
    return { passed: false, statusCode, responseMs: null, reason };
  } finally {
    await agent.destroy(); // close the pinned connections; nothing is reused between checks
  }
}

interface Hop {
  pins: Map<string, SafeTarget>;
  agent: Agent;
  resolve: Resolver | undefined;
  allowPrivate: boolean;
}

type LookupCallback = (error: Error | null, address: string | LookupAddress[], family?: number) => void;

/**
 * A replacement for DNS used by our HTTP connections: it returns the address we already checked,
 * and fails for any host we did not check (fail closed). Node asks for either one address or,
 * with options.all, a list; we answer both forms.
 */
export function pinnedLookup(pins: Map<string, SafeTarget>) {
  return (hostname: string, options: { all?: boolean }, callback: LookupCallback) => {
    const pin = pins.get(hostname);
    if (!pin) {
      callback(new Error(`No checked address for host "${hostname}"`), "", 4);
      return;
    }
    if (options.all) callback(null, [{ address: pin.address, family: pin.family }]);
    else callback(null, pin.address, pin.family);
  };
}

/**
 * fetch can follow redirects by itself, but then it would skip our SSRF check on the new
 * address. So we follow them by hand and re-check every hop.
 */
async function fetchFollowingRedirects(
  check: Pick<Check, "url" | "method">,
  signal: AbortSignal,
  maxRedirects: number,
  options: Hop,
): Promise<Response> {
  let currentUrl = check.url;
  for (let hop = 0; ; hop++) {
    // Look up + check ONCE per hop, then pin: the connection below can only go to this address.
    const target = await resolveSafeTarget(currentUrl, options.allowPrivate, options.resolve);
    options.pins.set(target.url.hostname, target);
    const response = await fetch(currentUrl, { method: check.method, redirect: "manual", signal, dispatcher: options.agent });
    const location = response.headers.get("location");
    if (!REDIRECT_STATUSES.has(response.status) || !location) return response;

    await response.body?.cancel(); // we do not need the redirect page itself
    if (hop >= maxRedirects) throw new Error(`Too many redirects (more than ${maxRedirects})`);
    currentUrl = new URL(location, currentUrl).toString(); // handles relative locations like "/ok"
  }
}

/** Reads the body as text but stops as soon as it is bigger than maxBytes. */
async function readBodyLimited(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > maxBytes) {
    await response.body?.cancel();
    throw new ResponseTooLargeError();
  }
  if (!response.body) return "";

  // The server may not send content-length (or may lie), so count bytes as they arrive.
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new ResponseTooLargeError();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function describeError(err: unknown, timedOut: boolean, timeoutMs: number, maxBytes: number): string {
  if (timedOut) return `No complete response within ${timeoutMs} ms (timed out)`;
  if (err instanceof ResponseTooLargeError) return `Response is larger than the ${maxBytes / 1024 / 1024} MB limit`;
  if (err instanceof UnsafeTargetError) return err.message;
  if (err instanceof TypeError && err.cause instanceof Error) {
    // Node's fetch hides the real reason (e.g. ECONNREFUSED) inside "cause".
    const code = (err.cause as NodeJS.ErrnoException).code;
    return `Could not connect: ${code ?? err.cause.message}`;
  }
  return err instanceof Error ? err.message : String(err);
}

// ---------- Rule evaluation (pure functions, easy to unit test) ----------

export interface ResponseFacts {
  statusCode: number;
  responseMs: number;
  body: string;
}

/** Returns one plain-language sentence per failed rule; an empty list means everything passed. */
export function evaluateRules(rules: Rule[], facts: ResponseFacts): string[] {
  const failures: string[] = [];
  for (const rule of rules) {
    const failure = evaluateRule(rule, facts);
    if (failure) failures.push(failure);
  }
  return failures;
}

function evaluateRule(rule: Rule, facts: ResponseFacts): string | null {
  switch (rule.type) {
    case "status-equals":
      return facts.statusCode === rule.status ? null : `Expected status ${rule.status} but got ${facts.statusCode}`;
    case "max-response-ms":
      return facts.responseMs <= rule.ms ? null : `Response took ${facts.responseMs} ms, limit is ${rule.ms} ms`;
    case "body-contains":
      return facts.body.includes(rule.text) ? null : `Body does not contain "${rule.text}"`;
    case "json-field-equals":
      return evaluateJsonField(rule.path, rule.value, facts.body);
  }
}

function evaluateJsonField(path: string, expected: unknown, body: string): string | null {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return `Body is not valid JSON, so field "${path}" could not be checked`;
  }
  const found = getJsonField(json, path);
  if (!found.exists) return `Field "${path}" is missing from the JSON body`;
  if (found.value === expected) return null;
  return `Field "${path}" is ${JSON.stringify(found.value)}, expected ${JSON.stringify(expected)}`;
}

/** Follows a dot path like "data.items.0.id". Returns exists=false if any step is missing. */
export function getJsonField(json: unknown, path: string): { exists: boolean; value?: unknown } {
  let current: unknown = json;
  for (const key of path.split(".")) {
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, key)) {
      return { exists: false };
    }
    current = (current as Record<string, unknown>)[key];
  }
  return { exists: true, value: current };
}
