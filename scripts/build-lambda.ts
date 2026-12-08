// Bundles each Lambda into ONE file: dist/lambda-<name>/index.mjs (+ a source map).
// esbuild follows every import (our code, zod, undici, the AWS SDK) and writes them into that
// file, so no Lambda needs a node_modules folder.
//   api, dispatcher, demo-target -> zipped by Terraform and uploaded
//   runner                       -> copied into the container image (docker/runner/Dockerfile)
//
//   npm run build:lambda
import { rm, stat } from "node:fs/promises";
import { build } from "esbuild";

const LAMBDAS = ["api", "dispatcher", "runner", "demo-target"];

for (const name of LAMBDAS) {
  const outdir = `dist/lambda-${name}`;
  await rm(outdir, { recursive: true, force: true });

  await build({
    entryPoints: { index: `src/lambda/${name}.ts` },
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
}
