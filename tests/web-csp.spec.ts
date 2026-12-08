// The Content-Security-Policy is written twice: in infra/web.tf (what CloudFront sends) and in
// web/vite.config.ts (what `vite preview` sends during the UI tests). They must stay identical,
// otherwise the UI tests would prove nothing about the real site.
import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";

/** The quoted strings inside the first [ ... ] after `marker`. */
function quotedListAfter(text: string, marker: string): string[] {
  const start = text.indexOf(marker);
  expect(start, `"${marker}" not found`).toBeGreaterThanOrEqual(0);
  const open = text.indexOf("[", start);
  const close = text.indexOf("]", open);
  return [...text.slice(open + 1, close).matchAll(/"([^"]*)"/g)].map((m) => m[1]!);
}

test("CloudFront and vite preview send the same Content-Security-Policy", () => {
  const terraform = readFileSync("infra/web.tf", "utf8");
  const vite = readFileSync("web/vite.config.ts", "utf8");

  const fromTerraform = quotedListAfter(terraform, "web_content_security_policy = join").map((d) => d.replaceAll("${var.aws_region}", "eu-north-1"));
  const fromVite = quotedListAfter(vite, "CONTENT_SECURITY_POLICY = [");

  expect(fromTerraform.length).toBeGreaterThan(5);
  expect(fromVite).toEqual(fromTerraform);
});

test("the policy forbids inline scripts and framing, and only allows our API and Cognito", () => {
  const directives = quotedListAfter(readFileSync("web/vite.config.ts", "utf8"), "CONTENT_SECURITY_POLICY = [");
  expect(directives).toContain("script-src 'self'");
  expect(directives).toContain("frame-ancestors 'none'");
  expect(directives).toContain("object-src 'none'");
  expect(directives.join(";")).not.toContain("unsafe-inline");
  expect(directives.join(";")).not.toContain("unsafe-eval");
  expect(directives.find((d) => d.startsWith("connect-src"))).toBe(
    "connect-src 'self' https://*.execute-api.eu-north-1.amazonaws.com https://cognito-idp.eu-north-1.amazonaws.com",
  );
});
