import { test, expect } from "@playwright/test";
import { assertSafeTarget, UnsafeTargetError } from "../src/core/ssrf.js";

// IP literals avoid real DNS, so these tests run offline.
const blockedUrls = [
  ["loopback", "http://127.0.0.1/"],
  ["loopback (other)", "http://127.8.9.10/"],
  ["private 10/8", "http://10.0.0.5/"],
  ["private 172.16/12", "http://172.20.1.1/"],
  ["private 192.168/16", "http://192.168.1.1/"],
  ["CGNAT 100.64/10", "http://100.64.0.1/"],
  ["cloud metadata", "http://169.254.169.254/latest/meta-data/"],
  ["this-network 0/8", "http://0.0.0.0/"],
  ["IPv6 loopback", "http://[::1]/"],
  ["IPv6 unique local", "http://[fd00::1]/"],
  ["AWS IPv6 metadata", "http://[fd00:ec2::254]/"],
  ["IPv6 link-local", "http://[fe80::1]/"],
  ["IPv4-mapped IPv6 loopback", "http://[::ffff:127.0.0.1]/"],
  ["decimal-encoded loopback", "http://2130706433/"],
  ["hex-encoded loopback", "http://0x7f.0.0.1/"],
  ["localhost by name (DNS)", "http://localhost:8080/"],
] as const;

test.describe("ssrf: blocked targets", () => {
  for (const [label, url] of blockedUrls) {
    test(`blocks ${label}: ${url}`, async () => {
      await expect(assertSafeTarget(url)).rejects.toThrow(UnsafeTargetError);
    });
  }
});

test.describe("ssrf: protocols and URL shape", () => {
  for (const url of ["ftp://example.com/", "file:///etc/passwd", "gopher://example.com/", "javascript:alert(1)"]) {
    test(`blocks protocol: ${url}`, async () => {
      await expect(assertSafeTarget(url)).rejects.toThrow(/protocol/);
    });
  }

  test("blocks a URL that is not a URL", async () => {
    await expect(assertSafeTarget("not a url")).rejects.toThrow(/not a valid URL/);
  });

  test("blocks credentials inside the URL", async () => {
    await expect(assertSafeTarget("http://user:pass@93.184.215.14/")).rejects.toThrow(/username or password/);
  });
});

test.describe("ssrf: allowed targets", () => {
  test("allows a public IPv4 address", async () => {
    const url = await assertSafeTarget("https://93.184.215.14/health");
    expect(url.hostname).toBe("93.184.215.14");
  });

  test("allows a public IPv6 address", async () => {
    await expect(assertSafeTarget("http://[2606:4700::1111]/")).resolves.toBeInstanceOf(URL);
  });

  test("allowPrivate=true lets tests reach loopback", async () => {
    await expect(assertSafeTarget("http://127.0.0.1:3000/", true)).resolves.toBeInstanceOf(URL);
  });

  test("allowPrivate=true still never allows cloud metadata", async () => {
    await expect(assertSafeTarget("http://169.254.169.254/", true)).rejects.toThrow(/never allowed/);
  });
});
