// Vite builds web/ into web/dist: index.html plus hashed files in assets/ (safe to cache "forever").
//   npm run web:dev       development server on http://localhost:5173 (needs web/public/config.json)
//   npm run web:build     production build
//   npm run web:preview   serves the build on http://127.0.0.1:4173 WITH the production security headers
import { defineConfig } from "vite";

// SAME policy as infra/web.tf (tests/web-csp.spec.ts checks that they match).
// The API address is a wildcard for this region: an exact address would make Terraform go round in
// a circle (API CORS needs the CloudFront address, CloudFront's headers would need the API address).
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'self' https://*.execute-api.eu-north-1.amazonaws.com https://cognito-idp.eu-north-1.amazonaws.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

export default defineConfig({
  // amazon-cognito-identity-js uses the "buffer" package, which expects Node's `global`.
  define: { global: "globalThis" },
  build: { outDir: "dist", emptyOutDir: true, target: "es2022" },
  server: { host: "localhost", port: 5173, strictPort: true },
  preview: {
    host: "127.0.0.1",
    port: 4173,
    strictPort: true,
    // The Playwright UI tests run against this, so they prove the app works under the real CSP.
    headers: {
      "Content-Security-Policy": CONTENT_SECURITY_POLICY,
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
    },
  },
});
