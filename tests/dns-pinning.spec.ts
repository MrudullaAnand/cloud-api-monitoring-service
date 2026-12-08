// DNS pinning (the Phase 1 open item "DNS rebinding").
// The attack: a host name answers "public IP" when we check it, then "169.254.169.254" when we
// connect. The fix: look up ONCE, check that address, connect to that SAME address.
// "pinned.test" does not exist in real DNS, so a successful request proves we used our pin.
import { test, expect } from "@playwright/test";
import { runCheck, pinnedLookup } from "../src/core/runner.js";
import { resolveSafeTarget, UnsafeTargetError, type SafeTarget } from "../src/core/ssrf.js";
import { startFixtureServer, type FixtureServer } from "../src/dev/fixture-server.js";

let server: FixtureServer;
let port: string;
test.beforeAll(async () => {
  server = await startFixtureServer();
  port = new URL(server.baseUrl).port;
});
test.afterAll(async () => server.close());

/** A fake DNS that answers from a list (one answer per call) and counts the calls. */
function fakeDns(...answers: string[][]) {
  const calls: string[] = [];
  const resolve = async (host: string) => {
    calls.push(host);
    return answers[Math.min(calls.length - 1, answers.length - 1)]!;
  };
  return { calls, resolve };
}

test.describe("resolveSafeTarget", () => {
  test("returns the checked address and its family", async () => {
    const dns = fakeDns(["93.184.215.14"]);
    const target = await resolveSafeTarget("https://pinned.test/x", false, dns.resolve);
    expect(target).toMatchObject({ address: "93.184.215.14", family: 4 });
    expect(target.url.hostname).toBe("pinned.test");
    expect(dns.calls).toEqual(["pinned.test"]);
  });

  test("blocks the host if ANY of its addresses is private", async () => {
    const dns = fakeDns(["93.184.215.14", "10.0.0.5"]);
    await expect(resolveSafeTarget("https://pinned.test/", false, dns.resolve)).rejects.toThrow(UnsafeTargetError);
  });

  test("the metadata address is blocked even when private targets are allowed", async () => {
    const dns = fakeDns(["169.254.169.254"]);
    await expect(resolveSafeTarget("http://pinned.test/", true, dns.resolve)).rejects.toThrow(/link-local/);
  });

  test("IP literals are not looked up", async () => {
    const dns = fakeDns(["10.0.0.1"]);
    expect((await resolveSafeTarget("http://[2606:4700::1]/", false, dns.resolve)).family).toBe(6);
    expect(dns.calls).toEqual([]);
  });
});

test.describe("runner connects to the pinned address", () => {
  test("a host name only our fake DNS knows is reached, with the original Host header", async () => {
    const dns = fakeDns(["127.0.0.1"]);
    const outcome = await runCheck(
      { url: `http://pinned.test:${port}/echo-host`, method: "GET", rules: [{ type: "json-field-equals", path: "host", value: `pinned.test:${port}` }] },
      { allowPrivate: true, resolve: dns.resolve },
    );
    expect(outcome).toMatchObject({ passed: true, statusCode: 200 });
    expect(dns.calls).toEqual(["pinned.test"]); // looked up exactly once
  });

  test("a rebinding DNS is asked only once, so its second (evil) answer is never used", async () => {
    // First answer: the allowed address. Every later answer: the metadata service.
    const dns = fakeDns(["127.0.0.1"], ["169.254.169.254"]);
    const outcome = await runCheck(
      { url: `http://pinned.test:${port}/ok`, method: "GET", rules: [{ type: "status-equals", status: 200 }] },
      { allowPrivate: true, resolve: dns.resolve },
    );
    expect(outcome.passed).toBe(true);
    expect(dns.calls).toHaveLength(1);
  });

  test("each redirect hop is looked up, checked and pinned again", async () => {
    const dns = fakeDns(["127.0.0.1"]);
    const outcome = await runCheck(
      { url: `http://pinned.test:${port}/redirect-ok`, method: "GET", rules: [{ type: "status-equals", status: 200 }] },
      { allowPrivate: true, resolve: dns.resolve },
    );
    expect(outcome.passed).toBe(true);
    expect(dns.calls).toEqual(["pinned.test", "pinned.test"]);
  });

  test("a private answer in production mode is blocked before any connection", async () => {
    const dns = fakeDns(["127.0.0.1"]);
    const outcome = await runCheck(
      { url: `http://pinned.test:${port}/ok`, method: "GET", rules: [{ type: "status-equals", status: 200 }] },
      { allowPrivate: false, resolve: dns.resolve },
    );
    expect(outcome).toMatchObject({ passed: false, statusCode: null });
    expect(outcome.reason).toMatch(/^Blocked target "pinned.test"/);
  });
});

test.describe("pinnedLookup (the DNS replacement our connections use)", () => {
  const pins = new Map<string, SafeTarget>([["pinned.test", { url: new URL("https://pinned.test/"), address: "93.184.215.14", family: 4 }]]);

  test("answers the single-address form", async () => {
    const answer = await new Promise((resolve) => pinnedLookup(pins)("pinned.test", {}, (e, a, f) => resolve({ e, a, f })));
    expect(answer).toEqual({ e: null, a: "93.184.215.14", f: 4 });
  });

  test("answers the list form (Node asks for all addresses when it tries IPv4 and IPv6)", async () => {
    const answer = await new Promise((resolve) => pinnedLookup(pins)("pinned.test", { all: true }, (e, a) => resolve({ e, a })));
    expect(answer).toEqual({ e: null, a: [{ address: "93.184.215.14", family: 4 }] });
  });

  test("refuses a host that was never checked (fail closed)", async () => {
    const error = await new Promise((resolve) => pinnedLookup(pins)("other.test", {}, (e) => resolve(e)));
    expect((error as Error).message).toBe('No checked address for host "other.test"');
  });
});
