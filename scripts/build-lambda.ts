// Bundles the API Lambda into ONE file: dist/lambda-api/index.mjs (+ a source map).
// esbuild follows every import (our code, zod, the AWS SDK) and writes them into that file, so the
// Lambda needs no node_modules folder. Terraform then zips dist/lambda-api/ and uploads it.
//
//   npm run build:lambda
import { rm, stat } from "node:fs/promises";
import { build } from "esbuild";

const outdir = "dist/lambda-api";
await rm(outdir, { recursive: true, force: true });

await build({
  entryPoints: { index: "src/lambda/api.ts" },
  outdir,
  outExtension: { ".js": ".mjs" }, // .mjs tells Lambda's Node runtime "this is an ES module"
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  minify: true,
  sourcemap: true, // with NODE_OPTIONS=--enable-source-maps, error stacks point at our .ts files
  legalComments: "none",
  // Some bundled packages still call require(); in an ES module that needs this small shim.
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  logLevel: "warning",
});

const { size } = await stat(`${outdir}/index.mjs`);
console.log(`Built ${outdir}/index.mjs (${Math.round(size / 1024)} KB)`);
