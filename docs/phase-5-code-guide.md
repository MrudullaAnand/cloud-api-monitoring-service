# Phase 5 code guide: web pages on S3 + CloudFront

This guide is for someone who knows Playwright and TypeScript test automation but is new to the
cloud. It builds on the guides for [Phase 3](phase-3-code-guide.md) (Cognito, API Gateway) and
[Phase 4](phase-4-code-guide.md) (timer, queue, runner).

---

## 1. What Phase 5 built, in plain words

Until now the system could only be used with scripts and curl. Phase 5 adds a **website** that
anyone can open at a public HTTPS address:

- **Users** sign in, see their checks (status, last result, 24 h uptime, next run), create and
  edit checks (by hand or from a template), pause/resume and delete them, look at one check's
  results and response-time chart, and see their usage against their limits.
- **Admins** also see **Accounts** (counts and limits per account; disable/enable; change limits)
  and **Health** (queue depth, dead letters, last dispatcher run).

How it is delivered:

- The site is **static files** (one HTML page, one JavaScript file, one CSS file). Vite builds them
  from plain TypeScript in `web/`. There is no server code for the site.
- The files live in a **private S3 bucket** (S3 = AWS's file storage). Nobody can read the bucket
  directly.
- **CloudFront** (AWS's content delivery network, "CDN") is the only thing allowed to read the
  bucket. It serves the files over HTTPS from edge locations near the visitor, and adds security
  headers to every response.
- The browser signs in **directly with Cognito** using **SRP**, then calls **our API Gateway** with
  the token. That is the same API as before: **no API route was added or changed.**

**API gaps found:** none. Every page uses only the 13 existing routes (section 5 lists which).

**Decisions that differ slightly from the brief (please confirm):**

1. **"HTTPS only"** is done as `redirect-to-https`: a visitor who types `http://` gets a redirect
   to `https://` and never receives content over HTTP. The stricter `https-only` would instead
   answer `http://` with an error page. HSTS then makes the browser use HTTPS by itself.
2. **The CSP allows any API Gateway address in eu-north-1** (`https://*.execute-api.eu-north-1.amazonaws.com`)
   instead of our exact API address. The exact address would create a **Terraform cycle**: the
   API's CORS setting needs the CloudFront address, so CloudFront's headers cannot also need the
   API's address. **CORS stays exact** (only our CloudFront address may call the API from a browser).
3. The CloudFront invalidation clears **`/`** as well as `/index.html` and `/config.json`, because
   CloudFront caches `https://site/` and `https://site/index.html` separately.
4. `npm test` still runs only the Node tests (no browser needed). The browser tests run with
   `npm run test:web`.
5. The variable `cors_allowed_origins` used to default to `["http://localhost:5173"]`. It now means
   "extra origins" and defaults to `[]`. The CloudFront address is always added, and localhost only
   when `allow_localhost_cors = true`.

---

## 2. File map

```
web/                                  NEW: the front end (built by Vite into web/dist)
  index.html            the one HTML page; loads src/main.ts; no inline script or style
  vite.config.ts        build settings + the CSP used by `vite preview` (same as CloudFront's)
  tsconfig.json         browser TypeScript settings (DOM types, Bundler resolution)
  env.d.ts              lets TypeScript accept `import "./styles.css"`
  config.example.json   what /config.json looks like (copy to web/public/config.json for web:dev)
  public/favicon.svg    copied to dist as-is
  src/
    main.ts             start-up: load /config.json, create auth + API client, start the router
    config.ts           loadConfig(): fetch and check /config.json, clear error if missing
    auth.ts             Cognito SRP sign-in, sessionStorage, refresh, sign-out (amazon-cognito-identity-js)
    api.ts              API client: Bearer token, one retry after 401, typed methods per route
    errors.ts           normaliseError(): BOTH error shapes -> friendly text; fieldErrors() for 400s
    dom.ts              h(): the only way HTML is made (text nodes, no innerHTML); confirmDialog()
    app.ts              hash router, header/nav, messages, loadInto() (Loading... -> content/error)
    format.ts           dates, "in 3 min", percentages, rule descriptions
    types.ts            JSON shapes of the API responses (no server code in the bundle)
    styles.css          plain CSS; visible focus; tables become cards on phones
    pages/
      signin.ts         sign-in form (+ "choose a new password" on first sign-in)
      dashboard.ts      My checks: table, pause/resume, edit, delete with confirm dialog
      check-form.ts     New / Edit: templates, rules editor, browser validation, 400/409 handling
      check-detail.ts   one check: facts, uptime/response stats, SVG chart, results table
      usage.ts          /me/usage with <meter> gauges
      admin-users.ts    Accounts: disable/enable, limits form per account
      admin-health.ts   Health: queue, dead letters, dispatcher heartbeat, warnings

infra/
  web.tf                NEW: S3 bucket (+ public access block, ownership, encryption, policy),
                        config.json object, Origin Access Control, response headers policy,
                        CloudFront distribution
  apigateway.tf         CHANGED: CORS = CloudFront address (+ localhost if allow_localhost_cors)
  variables.tf          CHANGED: cors_allowed_origins means "extra"; NEW allow_localhost_cors,
                        web_price_class
  outputs.tf            NEW outputs: web_url, web_bucket_name, cloudfront_distribution_id

scripts/deploy-web.ps1  NEW: YOU run it: build, upload with cache headers, invalidate CloudFront

playwright.web.config.ts  NEW: browser tests; builds the site and serves it with vite preview
playwright.config.ts      CHANGED: ignores tests/web (those need a browser)
tests/web/                NEW: 42 browser tests + 1 optional deployed test
  mock-backend.ts       fake API Gateway + fake Cognito (page.route)
  auth / dashboard / check-form / errors / admin / xss .spec.ts
  e2e-deployed.spec.ts  real AWS, skipped unless E2E_* variables are set
tests/web-errors.spec.ts  NEW: 8 Node tests of normaliseError / fieldErrors
tests/web-csp.spec.ts     NEW: 2 Node tests: the CSP in web.tf and vite.config.ts are identical
```

New packages (dev dependencies, bundled into the site by Vite): `vite` 7 and
`amazon-cognito-identity-js` 6. New npm scripts: `web:dev`, `web:build`, `web:preview`,
`test:web`. `typecheck` now also checks `web/`.

---

## 3. How the pieces connect

```
                         (1) https://dxxxx.cloudfront.net/            (static files)
 +-----------+  ----------------------------------------------->  +------------+  signed read  +--------------+
 |  Browser  |  <-----------------------------------------------  | CloudFront |  -----------> | S3 bucket    |
 |           |   index.html, assets/*.js|css, config.json          | + security |  (OAC, only   | (private)    |
 |           |   + CSP, HSTS, nosniff, X-Frame-Options headers    |   headers  |  GetObject)   | config.json  |
 |           |                                                    +------------+               | from Terraform|
 |           |                                                                                 +--------------+
 |           |  (2) SRP sign-in, refresh, revoke
 |           |  ----------------------------------->  Cognito  https://cognito-idp.eu-north-1.amazonaws.com
 |           |  <-----------------------------------  (ID, access, refresh tokens)
 |           |
 |           |  (3) GET /checks  Authorization: Bearer <ID token>
 |           |  ----------------------------------->  API Gateway (HTTP API, JWT authorizer, CORS)
 |           |  <-----------------------------------     -> API Lambda -> DynamoDB / SQS  (Phase 3-4)
 +-----------+
```

1. **Browser → CloudFront → S3.** CloudFront answers from its cache when it can. Otherwise it asks
   S3, signing the request with **Origin Access Control (OAC)**. The bucket policy allows
   `s3:GetObject` only to the CloudFront service **and only for this distribution's ARN**. The
   bucket blocks all public access, so the S3 URL itself returns "Access Denied".
2. **Browser → Cognito.** The sign-in library calls Cognito's public endpoint. The Cognito app
   client has **no secret** (a browser cannot keep one), and SRP means the password is never sent.
3. **Browser → API Gateway.** The page and the API have **different origins**
   (`dxxxx.cloudfront.net` and `abc123.execute-api...`). So the browser first asks API Gateway
   (an `OPTIONS` "preflight") whether this site may call it. API Gateway answers from its CORS
   setting. Only our CloudFront address is allowed. Then the real request goes through the JWT
   authorizer exactly as in Phase 3.

**The CSP (Content-Security-Policy) header** tells the browser what this page may do:
scripts and styles only from the site itself (no inline code), network calls only to the site,
this region's API Gateway and Cognito, no plugins, and no framing by other sites. Even if someone
managed to inject HTML, the browser would refuse to run inline scripts or send data elsewhere.

**Why hash routes (`#/checks/abc`)?** The part after `#` never reaches CloudFront. Every page is
the same `index.html`, and CloudFront never sees an unknown path, so no "rewrite every 404 to
index.html" rule is needed.

---

## 4. Sign-in and request flow, step by step

**Start-up** (`main.ts`)
1. The browser loads `index.html`, then `assets/index-<hash>.js` and `.css`.
2. `loadConfig()` fetches `/config.json` (`cache: "no-store"`). If it is missing or incomplete, the
   page says "The site is not configured" and why (for example "it is created by terraform apply").
3. `createAuth(config)` and `createApi(config, auth, onSessionExpired)` are created. The router
   shows the page for the current `#/...` address. Pages other than sign-in need a session;
   without one you are sent to `#/signin`.

**Sign-in with SRP** (`auth.ts`, `signin.ts`)
1. You type email and password. The form checks that both are filled.
2. The library makes a random secret `a` and sends `SRP_A` (derived from it) with your email:
   `InitiateAuth (USER_SRP_AUTH)`.
3. Cognito answers with a challenge (`PASSWORD_VERIFIER`: salt, `SRP_B`, a secret block).
4. The library combines your password, the salt and both numbers into a **signature** and sends
   only that: `RespondToAuthChallenge`. Cognito can check the signature because it stores a
   *verifier* of your password, not the password. **The password never leaves the browser**
   (a test checks every request for it).
5. Cognito returns three tokens: **ID token** (who you are: `sub`, `email`, `cognito:groups`;
   valid 60 min), **access token** (60 min) and **refresh token** (30 days).
6. If the account still has a temporary password, Cognito asks for a new one first
   (`NEW_PASSWORD_REQUIRED`). The page shows "Choose a new password". Accounts made with
   `create-test-user.ts` already have a permanent password, so you will not see this.

**Where the tokens live.** In **sessionStorage**, under keys like
`CognitoIdentityServiceProvider.<clientId>.<user>.idToken`. sessionStorage belongs to one tab and
is deleted when the tab closes. Other websites cannot read it. Nothing is in localStorage and
there are no cookies.

**Who is admin?** The page reads `cognito:groups` from the ID token **only to decide which menu
items to show**. The real check is on the server: the API refuses non-admins with `403` whatever
the page shows.

**Every API call** (`api.ts`)
1. `auth.getIdToken()` returns the stored ID token. If it has expired, the library first uses the
   refresh token (`InitiateAuth (REFRESH_TOKEN_AUTH)`) and stores the new tokens.
2. `fetch(api_url + path, { Authorization: "Bearer <ID token>" })`.
3. If the answer is **401**, the client forces **one** refresh and retries **once**. If it is still
   401, or the refresh fails (refresh token expired or revoked), the session is over: the tokens
   are cleared and you land on the sign-in page with "Your session has expired. Please sign in
   again." (When the refresh token is rejected, the library first retries for about 6 seconds.)
4. Any other error goes through **`normaliseError(status, body)`**, which handles every shape the
   browser can get:

| Body | Example | What the user sees |
|---|---|---|
| ours: `{ error: { code, message } }` | `409 check_limit_reached` | our message (already written for people) |
| API Gateway: `{ message }` | `401 Unauthorized`, `404 Not Found`, `429 Too Many Requests`, `503` | a friendly sentence for the status, e.g. "Not found." |
| any **429** | | "Slow down: too many requests. Wait a few seconds and try again." |
| not JSON / empty | HTML error page from a proxy | "Something went wrong on the server..." (never the raw HTML) |
| no answer at all | offline, DNS, CORS refused | "Cannot reach the server. Check your connection and try again." |

**Sign-out** calls the library's `signOut()`, which also asks Cognito to revoke the refresh token
(token revocation is enabled on the app client, so Cognito puts the `origin_jti` claim the library
looks for into the access token). Then `sessionStorage.clear()` removes everything
straight away, without waiting for Cognito.

---

## 5. Page by page

| Page | Address | API routes used | Notes |
|---|---|---|---|
| Sign in | `#/signin` | (Cognito only) | Wrong password → "Wrong email or password." and the password field is focused again |
| My checks | `#/` | `GET /checks`, `PATCH /checks/{id}` `{paused}`, `DELETE /checks/{id}` | Status badge: Passing / Failing / Paused / Waiting (no result yet). Last result with code and time, failure reason, 24 h uptime, "next run in 3 min". Delete opens a modal dialog with **Cancel focused** (Escape cancels). Empty state links to "Create your first check" |
| New check | `#/checks/new` | `GET /templates`, `POST /checks` | Template list from the API. Choosing a template hides the rules editor and sends `{ templateId, name, url, intervalMinutes, field?, value? }`. Otherwise up to 5 rules of 4 types |
| Edit check | `#/checks/{id}/edit` | `GET /checks/{id}`, `PATCH /checks/{id}` | Pre-filled. A JSON value that is the *string* `"200"` stays quoted, so it is not turned into the number 200 |
| Check detail | `#/checks/{id}` | `GET /checks/{id}`, `GET .../results?limit=50`, `GET .../stats?hours=24/168/720` | Uptime, average time, runs, failed. A bar chart (SVG, red = failed) with a text label for screen readers, and a results table with the reason and correlation ID of each run |
| Usage | `#/usage` | `GET /me/usage` | Checks and runs as "n of limit" with a `<meter>` |
| Accounts (admin) | `#/admin/users` | `GET /admin/users`, `PATCH /admin/users/{id}` | Email, state, checks/limit, runs/limit, alerts. Disable/Enable. Limits form per account (empty = default → sends `null`) |
| Health (admin) | `#/admin/health` | `GET /admin/health` | Queue depth, dead letters (warning if > 0), runs/failures 24 h, last dispatcher run (warning if older than 15 min), Refresh button |

`GET /admin/usage` is not used: `/admin/users` already has the same numbers per account.

**The form: browser first, API decides.** The browser catches the obvious mistakes before
sending: empty name, URL not http(s), status not 100-599, ms not 1-30000, empty path or text.
Then the API validates again.
- A **400** `validation_error` has messages like `name: Too big ...; rules.0.status: Too big ...`.
  `fieldErrors()` splits them and puts each message under its field (`aria-invalid` + a linked
  error line). Focus moves to the first bad field. Text that belongs to no field goes to the
  message at the top.
- `unsafe_url` / `unresolvable_url` go under the URL field.
- **409** shows the API's message ("Check limit reached (10). Ask an admin to raise it.") with a
  link to the Usage page.

**Safety: no HTML from data, ever.** Every page builds its elements with `h()` in `dom.ts`, which
turns strings into **text nodes**. A check called `<img src=x onerror=...>` is displayed as those
characters and never becomes an image. `h()` also refuses `on...` and `style` attributes and any
link that is not `#...`, `/...` or `http(s)://`. There is no `innerHTML` in `web/src`. The XSS
test puts `<script>`, `<img onerror>` and `<svg onload>` payloads in a check name, URL, failure
reason, correlation ID and an account's email, and proves that nothing ran.

**Accessibility:**
- Every input has a `<label>`, and hints and errors are linked with `aria-describedby`.
- A "Skip to content" link comes first.
- After each page change, focus moves to the page's `<h1>`.
- Errors use `role="alert"`; info messages use `role="status"`.
- The current menu item has `aria-current="page"`.
- Focus outlines are visible.
- The confirm dialog is a real modal `<dialog>`.
- Tables turn into labelled cards on narrow screens.
- A test fills and submits the whole form with the keyboard only.

---

## 6. Terraform walkthrough (`infra/web.tf` and the small edits)

| Resource | Why |
|---|---|
| `aws_s3_bucket.web` | Name `<project>-web-<account id>` (bucket names are global, so the account id makes it unique; it is read from AWS, not hard-coded). `force_destroy = true` so `terraform destroy` also removes the uploaded files |
| `aws_s3_bucket_public_access_block.web` | All four "block public" switches on |
| `aws_s3_bucket_ownership_controls.web` | `BucketOwnerEnforced`: ACLs off, only policies count |
| `aws_s3_bucket_server_side_encryption_configuration.web` | SSE-S3 (AES-256, free). **Versioning is off** (not configured): the site can be rebuilt from git |
| `aws_s3_bucket_policy.web` | `s3:GetObject` on `bucket/*` for `cloudfront.amazonaws.com` **only when** `AWS:SourceArn` = our distribution. No list, no write |
| `aws_s3_object.web_config` | `/config.json` = `{ api_url, user_pool_id, app_client_id, aws_region }` taken from the other resources. `Cache-Control: no-cache` |
| `aws_cloudfront_origin_access_control.web` | CloudFront signs its requests to S3 (SigV4). This is the modern replacement for "OAI" |
| `data.aws_cloudfront_cache_policy` `Managed-CachingOptimized` | AWS's ready-made policy: follows each file's `Cache-Control`, ignores cookies and query strings, gzip + brotli |
| `aws_cloudfront_response_headers_policy.web` | CSP (below), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Strict-Transport-Security: max-age=31536000; includeSubDomains`. `override = true` everywhere |
| `aws_cloudfront_distribution.web` | `default_root_object = index.html`, `redirect-to-https`, `http2and3`, `PriceClass_100` (`web_price_class`), `compress = true`, IPv6, GET/HEAD only, default `*.cloudfront.net` certificate, no geo restriction, **no custom error pages** (not needed with hash routes) |

The CSP (the same text is in `web/vite.config.ts`; `tests/web-csp.spec.ts` fails if they differ):

```
default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self';
connect-src 'self' https://*.execute-api.eu-north-1.amazonaws.com https://cognito-idp.eu-north-1.amazonaws.com;
object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'
```

**Caching plan:**

| File | `Cache-Control` | Set by |
|---|---|---|
| `assets/index-<hash>.js`, `.css` | `public, max-age=31536000, immutable` (1 year) | deploy-web.ps1 |
| `index.html` | `no-cache` (always ask again) | deploy-web.ps1 |
| `config.json` | `no-cache` | Terraform |
| `favicon.svg` | `public, max-age=300` | deploy-web.ps1 |

A new build gets new asset file names, so the long cache never serves old code: the new
`index.html` simply points to new files. CloudFront's minimum TTL in this policy is 1 second, so
`no-cache` files are at most a second old at the edge. The invalidation in the deploy script clears
them at once anyway.

**CORS without a cycle** (`apigateway.tf`):

```hcl
cors_origins = distinct(concat(
  ["https://${aws_cloudfront_distribution.web.domain_name}"],
  var.allow_localhost_cors ? ["http://localhost:5173"] : [],
  var.cors_allowed_origins,
))
```

The dependencies only go one way: API → CloudFront → (bucket, OAC, headers policy). The headers
policy uses only the region, never the API. `terraform validate` and `plan` show no cycle.

**New variables:** `allow_localhost_cors` (default `false`), `web_price_class` (default
`PriceClass_100`). **Changed:** `cors_allowed_origins` default `[]` ("extra origins").
**New outputs:** `web_url`, `web_bucket_name`, `cloudfront_distribution_id`. All new resources get
the `Project` tag through the provider's `default_tags`, where AWS supports tags. The OAC and the
headers policy cannot be tagged.

**Plan result** (on your current, empty state): **68 to add, 0 to change, 0 to destroy**: the 59
Phase 4 resources plus 9 new ones. On an account where Phase 4 is already deployed it should be
**9 to add, 1 to change**: the API, whose CORS origins change in place.

---

## 7. How to deploy

You run all of this. Claude never runs `apply`, `destroy`, uploads to S3 or invalidates CloudFront.

> **PowerShell note:** `npm run <script> -- --flag` does **not** pass flags on in PowerShell. Use
> `npx tsx scripts/<file>.ts --flag`. The two `.ps1` scripts take no flags you need.

**0. Your state is empty right now** (everything was destroyed). Your `terraform.tfvars` still
names a runner image, but that image was deleted with its ECR repository. So first redo Phase 4's
first-deploy steps 1-2 ([Phase 4 guide, section 6](phase-4-code-guide.md#6-how-to-deploy)):
- create the ECR repository with `-target`;
- run `.\scripts\build-and-push-runner.ps1`;
- put the new `runner_image_uri` line in `infra/terraform.tfvars`.

**1. Build and check:**

```powershell
npm ci
npm run typecheck; npm test            # 329 tests
npx playwright install chromium        # once, for the browser tests
npm run test:web                       # 42 passed, 1 skipped
npm run build:lambda
```

**2. Create everything** (CloudFront takes about 3-10 minutes to create):

```powershell
terraform -chdir=infra plan -out tfplan      # read it: 68 to add from empty (9 + 1 change if Phase 4 is up)
terraform -chdir=infra apply tfplan
```

If AWS refuses to create the distribution with a message like *"Your account must be verified
before you can add new CloudFront resources"*, open a case with AWS Support (Account and billing,
free). Some new accounts have reported this. Everything else in the plan does not depend on it.

**3. Upload the site:**

```powershell
.\scripts\deploy-web.ps1
```

It:
- reads `web_bucket_name`, `cloudfront_distribution_id` and `web_url` from `terraform output`;
- runs `npm run web:build`;
- syncs `assets/` one file type at a time, with the right `Content-Type` and a 1-year cache;
- uploads the root files, then `index.html` **last** with `no-cache`. It never touches
  `config.json`;
- invalidates `/`, `/index.html` and `/config.json`;
- prints the address.

Any failing command stops the script. If PowerShell refuses to run scripts:
`Set-ExecutionPolicy -Scope Process Bypass`.

**4. Create users to sign in with** (as in Phase 3; the password is printed once):

```powershell
$env:USER_POOL_ID = terraform -chdir=infra output -raw user_pool_id
npx tsx scripts/create-test-user.ts --email alice@example.com
npx tsx scripts/create-test-user.ts --email root@example.com
npx tsx scripts/make-admin.ts --email root@example.com
```

**5. Open the site:**

```powershell
terraform -chdir=infra output -raw web_url      # e.g. https://d1abcdef.cloudfront.net
```

Sign in as alice: create a check, wait up to 5 minutes, open it. Then sign in as root. **An
account appears under Accounts only after its first sign-in**, because the users table entry is
created on the first API request. Sign in as alice at least once.

**Later changes:**
- Front end only: `.\scripts\deploy-web.ps1` (no `terraform apply`).
- `infra/` changes: `plan` + `apply`. If `config.json` changes (a new API or user pool), run
  `deploy-web.ps1` afterwards so the invalidation clears the old copy. Otherwise it expires within
  about a second anyway.

**Develop locally against the real API** (optional):

```powershell
# allow the dev server's origin for CORS
#   add  allow_localhost_cors = true  to infra/terraform.tfvars, then plan + apply
@{
  api_url       = terraform -chdir=infra output -raw api_url
  user_pool_id  = terraform -chdir=infra output -raw user_pool_id
  app_client_id = terraform -chdir=infra output -raw app_client_id
  aws_region    = "eu-north-1"
} | ConvertTo-Json | Out-File -Encoding utf8 web/public/config.json    # git-ignored
npm run web:dev                                                        # http://localhost:5173
```

Set `allow_localhost_cors` back to `false` when you are done.

---

## 8. How to test

| What | Command | Needs AWS? |
|---|---|---|
| Type check (server + web) | `npm run typecheck` | no |
| Node tests (**329** = 319 + 10) | `npm test` | no |
| Browser tests (**42** + 1 skipped) | `npm run test:web` (needs `npx playwright install chromium` once) | no |
| One browser test file | `npx playwright test -c playwright.web.config.ts tests/web/xss.spec.ts` | no |
| Watch the browser | `npx playwright test -c playwright.web.config.ts --headed` or `--ui` | no |
| Build only | `npm run web:build` (output in `web/dist`) | no |
| Real end-to-end (deployed site) | see below | yes |

**How the browser tests work.**
- `playwright.web.config.ts` builds the real site and serves it with `vite preview` on
  `http://127.0.0.1:4173`. Preview sends **the same CSP** as CloudFront, so the tests also prove
  the app runs with no inline code.
- `tests/web/mock-backend.ts` answers the page's network calls with `page.route`:
  - `/config.json`: a test configuration;
  - **Cognito**: a real-looking `PASSWORD_VERIFIER` challenge, so the real library really runs
    its SRP code, then tokens or `NotAuthorizedException`;
  - **the API**: an in-memory list of checks. It returns 401 `{message}` for a missing or expired
    token, like the JWT authorizer, and 403 on admin routes for non-admins.
- `respondOnce(...)` and `respondAlways(...)` inject any status and body.
- `seedSession()` starts a test already signed in.

| File | Tests | Proves |
|---|---|---|
| `auth.spec.ts` | 11 | SRP sign-in works and **the password is in no request**; the token goes as `Bearer`; tokens only in sessionStorage; wrong password; empty form; new-password challenge; signed-out redirect; **expired token + failed refresh → sign-in with "session expired"**; expired token + working refresh → silent refresh; 401 → one refresh + retry; 401 twice → signed out; sign-out clears storage; missing `config.json` message |
| `dashboard.spec.ts` | 7 | empty state; status/last result/uptime/next run for 4 kinds of checks; pause/resume sends `PATCH {paused}`; delete: Escape cancels, Delete deletes; detail page with rules, stats, chart, failure reasons and period switch; friendly 404; usage meters |
| `check-form.spec.ts` | 8 | create with rules (exact JSON sent); browser validation sends nothing; **400 field errors on the right fields**; `unsafe_url` on URL; **409 limit message + Usage link**; templates send `templateId`; edit pre-fills and PATCHes; **keyboard only**: Tab order and Enter submits |
| `errors.spec.ts` | 7 | our shape; API Gateway `{message}` 404; **429 → "slow down"** (both shapes); 503; 403 `account_disabled`; network failure |
| `admin.spec.ts` | 7 | **non-admins see no admin links and admin URLs show "Admins only" without calling the API**; disable/enable; limits (`25` and empty → `null`); validation; API error shown; **403 handled even when the page is shown**; health numbers, dead-letter warning, refresh; stale dispatcher warning |
| `xss.spec.ts` | 2 | `<script>`, `<img onerror>` and `<svg onload>` in name, URL, reason, correlation ID, the delete dialog, the edit form and an admin-visible email are shown as text; `window.__xss` stays undefined; no `img`/`script` elements created |
| `e2e-deployed.spec.ts` | 1 (skipped) | real site: sign in, create, see, delete; fails on any console error (CSP/CORS) |
| `tests/web-errors.spec.ts` | 8 (Node) | `normaliseError` for every shape and odd bodies; `fieldErrors` splitting |
| `tests/web-csp.spec.ts` | 2 (Node) | CloudFront's and preview's CSP are identical; no `unsafe-inline` / `unsafe-eval` |

The 42 browser tests were run 3 times in a row (`--repeat-each 3`) with no failures.

**Real end-to-end test** (after deploying; it creates one check and deletes it):

```powershell
$env:E2E_BASE_URL = terraform -chdir=infra output -raw web_url
$env:E2E_EMAIL    = "alice@example.com"
$env:E2E_PASSWORD = "<alice password>"
npx playwright test -c playwright.web.config.ts e2e-deployed
```

This test also exercises real SRP, real CORS and the real CSP headers, which no local test can
prove.

---

## 9. Cost, free tier, known limits, and Phase 6

**Is CloudFront available on the AWS Free plan?** What I checked:
- AWS's list of services for new (Free plan) accounts includes **Amazon CloudFront, except
  Lambda@Edge**. This design does not use Lambda@Edge.
- The newer **CloudFront flat-rate plans** (including the one called "Free") are **not available
  to Free plan accounts**. We do not use them: the distribution is ordinary pay-as-you-go, which
  has an always-free monthly allowance.
- With your default profile, a **read-only** `aws cloudfront list-distributions` call worked
  (0 distributions), so the account can use the CloudFront API.
- **Not verified:** that *creating* a distribution succeeds on your account. I created nothing.
  See the note in section 7, step 2.

| Service | Use (course scale) | Allowance (as I know it; check your account) | Expected |
|---|---|---|---|
| CloudFront | a few thousand requests, a few MB/month (the site is ~40 kB gzipped) | always free: 1 TB out + 10 M requests per month | $0 |
| CloudFront invalidations | 3 paths per deploy | first 1,000 paths/month free | $0 |
| S3 | < 1 MB stored; GETs only on CloudFront cache misses; a few PUTs per deploy | 5 GB, 20,000 GET, 2,000 PUT (free tier) | $0 |
| Cognito | SRP sign-ins and refreshes | Lite: 10,000 monthly active users free | $0 |
| API Gateway, Lambda, DynamoDB | the pages call the same routes as the scripts did | as in Phases 3-4 | unchanged. The dashboard makes 2 DynamoDB reads per check per load; the admin pages still scan (Phase 7) |

Nothing with a fixed hourly price was added: no custom domain, no certificate, no WAF, no
Lambda@Edge, no CloudFront Functions. After the first day, check **Billing → Free tier** and
**Cost Explorer** filtered by `Project = cloud-api-monitoring-service`.

**Could not verify without deploying:**
- CloudFront availability and cost on your Free plan account (see above);
- **real SRP against the real user pool**. The fake Cognito accepts any proof; the maths is
  only checked by real Cognito (run the E2E test);
- **real CORS**: the preflight from the CloudFront origin to API Gateway (the E2E test fails on
  console errors);
- the CSP with the real Cognito and API addresses;
- `deploy-web.ps1`, which was only syntax-checked (0 parse errors), not run;
- the real `Content-Type` and cache headers served by CloudFront. Check them with
  `curl.exe -I https://<web_url>/`.

**Known limits:**

1. **CSP allows any API Gateway in eu-north-1** (section 1, item 2). CORS is exact. A custom domain
   for the API, or a second `apply` that passes the API address in, would allow an exact CSP.
2. **Default CloudFront certificate**: only `*.cloudfront.net` addresses, and the minimum TLS
   version cannot be raised. Browsers still use TLS 1.2/1.3.
3. **Tokens in sessionStorage** can be read by JavaScript running in the page. That is why there
   is no `innerHTML` and the CSP forbids inline and foreign scripts. Each tab has its own session,
   so a new tab may ask you to sign in again.
4. **A rejected refresh token takes about 6 s** to reach the sign-in page (the library's retries).
5. **No sign-up or "forgot password" in the site.** Accounts are created by an admin with the
   scripts (`allow_self_signup = false`). No route lets an admin create users from the UI.
6. **Accounts list = users who used the API at least once** (the users table entry is created on
   the first request).
7. **Field errors depend on the API's message format** (`field: message; ...`). If the API's
   validation messages change, the errors still appear, but at the top of the form instead of next
   to the field.
8. **Old hashed assets are never deleted** from the bucket (a few kB per deploy), so tabs that
   still have the old `index.html` keep working.
9. **`amazon-cognito-identity-js` is in maintenance mode** (AWS now points to Amplify). It was
   chosen because it is small and framework-free, and it works with the current Cognito API.
10. Still open: all alerts go to one inbox (Phase 4); admin pages scan the tables (Phase 7); no
    tracing or alarms yet (Phase 7).

**Phase 6: features.** Not started. CLAUDE.md lists it only as "Features". The scope is yours to
decide. Candidates that came up while building Phase 5: per-user alert emails (SNS filter
policies or SES), "forgot password" with Cognito, a "run now" button (needs a new API route), and
showing `/admin/usage` history.
