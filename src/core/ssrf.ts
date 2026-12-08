// SSRF guard. "Server-Side Request Forgery" is when a user tricks our server into calling
// an address the user could not reach themselves, e.g. the cloud metadata service at
// 169.254.169.254 (which can hand out AWS credentials) or internal services on 10.x.x.x.
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

export class UnsafeTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeTargetError";
  }
}

/** The host name does not exist (or DNS is down). Not an attack, but we still cannot call it. */
export class UnresolvableHostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnresolvableHostError";
  }
}

/** Private, loopback, CGNAT and other non-public ranges. Allowed only when allowPrivate=true (tests). */
const privateRanges = new BlockList();
privateRanges.addSubnet("0.0.0.0", 8, "ipv4"); // "this network"
privateRanges.addSubnet("10.0.0.0", 8, "ipv4"); // private
privateRanges.addSubnet("100.64.0.0", 10, "ipv4"); // CGNAT (carrier-grade NAT)
privateRanges.addSubnet("127.0.0.0", 8, "ipv4"); // loopback
privateRanges.addSubnet("172.16.0.0", 12, "ipv4"); // private
privateRanges.addSubnet("192.0.0.0", 24, "ipv4"); // IETF protocol assignments
privateRanges.addSubnet("192.168.0.0", 16, "ipv4"); // private
privateRanges.addSubnet("198.18.0.0", 15, "ipv4"); // benchmarking
privateRanges.addSubnet("224.0.0.0", 4, "ipv4"); // multicast
privateRanges.addSubnet("240.0.0.0", 4, "ipv4"); // reserved + broadcast
privateRanges.addAddress("::", "ipv6"); // unspecified
privateRanges.addAddress("::1", "ipv6"); // loopback
// Note: IPv4-mapped IPv6 like ::ffff:127.0.0.1 needs no rule here; BlockList checks it
// against the IPv4 rules above automatically (a test proves this).
privateRanges.addSubnet("64:ff9b::", 96, "ipv6"); // NAT64 (could hide an IPv4 private address)
privateRanges.addSubnet("fc00::", 7, "ipv6"); // unique local (includes AWS IPv6 metadata fd00:ec2::254)
privateRanges.addSubnet("ff00::", 8, "ipv6"); // multicast

/** Link-local holds the cloud metadata service. Blocked ALWAYS, even when allowPrivate=true. */
const alwaysBlocked = new BlockList();
alwaysBlocked.addSubnet("169.254.0.0", 16, "ipv4"); // includes 169.254.169.254
alwaysBlocked.addSubnet("fe80::", 10, "ipv6");

function ipFamily(address: string): "ipv4" | "ipv6" {
  return isIP(address) === 6 ? "ipv6" : "ipv4";
}

/** Why this address is not allowed, or null if it is allowed. */
export function blockedReason(address: string, allowPrivate: boolean): string | null {
  const family = ipFamily(address);
  if (alwaysBlocked.check(address, family)) {
    return `address ${address} is link-local (cloud metadata range) and is never allowed`;
  }
  if (!allowPrivate && privateRanges.check(address, family)) {
    return `address ${address} is private, loopback or reserved`;
  }
  return null;
}

/** Looks up every IP address of a host name. Replaceable in tests (see RunOptions.resolve). */
export type Resolver = (host: string) => Promise<string[]>;

/** A URL that passed the SSRF check, plus the ONE address we checked and must connect to. */
export interface SafeTarget {
  url: URL;
  address: string;
  family: 4 | 6;
}

/**
 * Throws UnsafeTargetError unless the URL is http/https and every IP its host resolves to is public.
 * Returns the parsed URL. allowPrivate=true is for tests that call a local server only.
 */
export async function assertSafeTarget(rawUrl: string, allowPrivate = false): Promise<URL> {
  return (await resolveSafeTarget(rawUrl, allowPrivate)).url;
}

/**
 * Like assertSafeTarget, but also returns the checked IP address. The runner connects to exactly
 * this address ("pinning"), so DNS cannot give a different, private answer between the check and
 * the connection (that trick is called DNS rebinding).
 */
export async function resolveSafeTarget(rawUrl: string, allowPrivate = false, resolve: Resolver = resolveAll): Promise<SafeTarget> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UnsafeTargetError(`"${rawUrl}" is not a valid URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new UnsafeTargetError(`protocol "${url.protocol}" is not allowed, only http and https`);
  }
  if (url.username || url.password) {
    throw new UnsafeTargetError("URLs with a username or password are not allowed");
  }

  // The URL parser already turns tricks like "http://2130706433/" into "127.0.0.1".
  // IPv6 hosts come wrapped in [brackets], which we strip.
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  const addresses = isIP(host) ? [host] : await resolve(host);
  if (addresses.length === 0) throw new UnresolvableHostError(`Could not resolve host "${host}" (no addresses)`);

  // A hostname can resolve to several IPs; every one of them must be allowed.
  for (const address of addresses) {
    const reason = blockedReason(address, allowPrivate);
    if (reason) throw new UnsafeTargetError(`Blocked target "${url.hostname}": ${reason}`);
  }
  const address = addresses[0]!;
  return { url, address, family: isIP(address) === 6 ? 6 : 4 };
}

async function resolveAll(host: string): Promise<string[]> {
  try {
    const records = await lookup(host, { all: true, verbatim: true });
    return records.map((r) => r.address);
  } catch {
    throw new UnresolvableHostError(`Could not resolve host "${host}" (DNS lookup failed)`);
  }
}
