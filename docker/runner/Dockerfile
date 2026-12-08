# The runner Lambda's container image: AWS's official Node 22 Lambda base image plus ONE file,
# our bundled runner (dist/lambda-runner/index.mjs from `npm run build:lambda`).
# No node_modules, no Playwright browsers: the runner only makes HTTP requests.
#
# Build for the SAME architecture as the Lambda (variable runner_architecture, default x86_64):
#   docker build --platform linux/amd64 --provenance=false -f docker/runner/Dockerfile -t runner .
# --provenance=false: Lambda rejects the extra "attestation" manifest that newer Docker adds.
FROM public.ecr.aws/lambda/nodejs:22

COPY dist/lambda-runner/ ${LAMBDA_TASK_ROOT}/

ENV NODE_OPTIONS=--enable-source-maps

# "index.handler" = the export `handler` in index.mjs
CMD ["index.handler"]
