# Phase 2 code guide: the local API

This guide is for someone who knows Playwright and TypeScript test automation but has no cloud
background. It builds on [phase-1-code-guide.md](phase-1-code-guide.md).

---

## 1. What Phase 2 built, in plain words

Phase 1 built the "engine" (run checks, queue jobs, store results). Phase 2 puts a **web API**
in front of it, so a website or `curl` can use the engine. It still runs entirely on your laptop.
There is still no AWS.

- **13 routes**: users manage their own checks and read results, stats and usage. Admins
  enable/disable accounts, set limits and look at system health.
- **Roles**: every request says who is calling through *claims*, small facts that a login
  system vouches for (user id, email, groups). A `user` can only touch their own data.
  An `admin` can manage accounts but **cannot see anyone's checks**.
- **Tenant isolation** (one customer can never see another's data): asking for someone else's
  check gives exactly the same "404 Check not found" as asking for a check that does not exist.
- **Handlers shaped like AWS Lambda**: each request is an *event* object, in the same shape
  API Gateway will send in Phase 3. Each response is `{ statusCode, headers, body }`. Phase 3 can
  deploy these files unchanged.
- **A local dev server** (`npm run dev`) turns real HTTP requests into those events. Login is
  faked with a header, so the server refuses to start unless you set `DEV_AUTH=true` on purpose.
- **Two Phase 1 fixes**: results are now keyed by *check + time slot*, so a retried job overwrites
  its result instead of duplicating it, and the worker never alerts or counts twice for the same slot.
- **103 new tests** (204 in total). Most call the handlers directly. One file starts the real
  HTTP server and uses Playwright's `request` fixture, the same tool you would use for API testing.

---

## 2. New and changed files

```
src/api/                 NEW
  http.ts       event/response types, ApiError, json helpers, body + query validation
  auth.ts       read claims -> Caller; requireUser / requireAdmin; disabled-account check
  router.ts     "GET /checks/{id}" matching, error -> JSON, x-request-id header
  context.ts    the injected dependencies (store, queue, clock, logger, options)
  app.ts        createApi(deps): the route table; the whole API as one function
  checks.ts     user routes for checks, results, stats
  me.ts         GET /templates, GET /me/usage
  admin.ts      admin routes
  server.ts     local dev server (DEV_AUTH guard, x-dev-user fake login, 1-minute scheduler)
src/core/                CHANGED
  types.ts      Result has a new "slot" field
  store.ts      results keyed by userId#checkId#slot; getResult, listRecentResults,
                countResultsSince, heartbeats; counters never go below 0
  queue.ts      depth() and deadLetterCount() added to the Queue interface (size() removed)
  dispatcher.ts records a "dispatcher" heartbeat after each run
  worker.ts     skips a job whose result already exists; saves the result after the alert
  ssrf.ts       UnresolvableHostError (DNS failure) separate from UnsafeTargetError
  templates.ts  TEMPLATE_IDS list, so the API can validate template ids
scripts/curl-examples.sh  runs every docs/api-examples.md example against the dev server
tests/api/*.spec.ts       the new API tests (npm run test:api)
```

### `src/api/http.ts`
- `ApiEvent`: the subset of the API Gateway event we use: `httpMethod`, `path`,
  `queryStringParameters`, `body` (always a **string**, or null), and
  `requestContext.authorizer.claims`.
- `ApiResponse`: `{ statusCode, headers, body }`, where body is a string (already JSON-encoded).
- `ApiError(status, code, message)`: handlers **throw** this, and the router turns it into
  `{ "error": { "code", "message" } }`. It works like `expect()` in a test: stop at the first problem.
- `json(status, body)`, `noContent()`, `errorResponse(...)`.
- `parseBody(event, schema)`: `JSON.parse` + zod. Broken JSON gives `400 invalid_json`. A wrong
  shape gives `400 validation_error` with a readable message like `rules.0.status: Too big: …`.
- `readIntQuery(event, "limit", { defaultValue, min, max, clampToMax })` for `?limit=` / `?hours=`.

### `src/api/auth.ts`
- `readCaller(event)` reads `sub` (user id), `email` and `cognito:groups` from the claims **only**.
  Missing, empty or odd values give `401 unauthorized`. A `#` in the user id is refused because
  the store joins keys with `#`.
- `parseGroups(raw)`: AWS sends groups as an array, `"admin,user"` or `"[admin user]"` depending on
  the gateway type. All three are accepted.
- `requireUser(event)`: the caller must be in group `user` or `admin`, else `403`.
- `requireAdmin(event)`: the caller must be in `admin`, else `403 "Admin access required"`.
- `ensureActiveAccount(caller, store, now)`: creates the user record on the first request (Cognito
  knows the user before our table does). A **disabled** account gets `403 account_disabled`.
- `requireActiveUser` / `requireActiveAdmin`: the first line of every handler.

### `src/api/router.ts`
- `matchPath("/checks/{id}/results", "/checks/abc/results")` returns `{ id: "abc" }`, or null if it does not fit.
- `createRouter(routes, logger)` returns `(event) => response`:
  - unknown path gives `404 route_not_found`; known path with a wrong method gives `405`;
  - `ApiError` becomes its JSON error;
  - **any other error** becomes a generic `500 internal_error` whose message only contains the
    request id. The real error (with details) goes to the **log**, never to the caller;
  - adds an `x-request-id` header to every response and logs one line per request.

### `src/api/context.ts`
`ApiDeps` = `{ store, queue, logger?, now?, newId?, options?: { allowPrivateTargets? } }`.
`resolveDeps` fills in defaults. This is the same dependency injection as `dispatch(now, deps)` in
Phase 1. Tests pass an `InMemoryStore` and a fake clock.

### `src/api/app.ts`
`createApi(deps)` builds the route table (section 5) and returns one function. In Phase 3 the
Lambda file is basically `export const handler = createApi({ store: dynamoStore, queue: sqsQueue })`.

### `src/api/checks.ts`
- `createCheck`: body is either a full check or `{ templateId, name, url, field?, value?,
  intervalMinutes? }`. Unknown fields (like `userId`) give `400` (`.strict()`). Then:
  limit check (`409 "Check limit reached (N). Ask an admin to raise it."`), then the **SSRF check at
  save time** (`400 unsafe_url` / `unresolvable_url`), then save with `nextRunAt = now`, and add 1 to
  the `checks` counter. Returns `201`.
- `listChecks`: my checks plus `latestResult` (summary) and `uptimePercent24h`.
- `getCheck`, `updateCheck` (PATCH: `name`, `url`, `rules`, `intervalMinutes`, `paused`; the
  merged check is re-validated; a changed URL is SSRF-checked again), `deleteCheck` (`204`, and
  1 is taken off the `checks` counter).
- `listResults` (`?limit=` default 50, cut to 200), `getStats` (`?hours=` default 24, 1..720,
  output of Phase 1 `computeStats`).
- `loadOwnCheck(store, userId, checkId)`: **the isolation rule in one place**. It looks up
  `userId + checkId`. Not found, wrong owner or malformed id all throw the identical
  `404 check_not_found`.

### `src/api/me.ts`
`listTemplates` (the 4 Phase 1 templates) and `getMyUsage`: `{ month, checks (how many you have
now), runs, alerts, limits }`.

### `src/api/admin.ts`
- `listUsers`: per user `userId, email, disabled, checkCount, runsThisMonth, alertsThisMonth,
  limits, limitOverrides`. Built by `adminView`, which only uses **counts**.
- `updateUser`: `{ disabled?, maxChecks? (1..100 or null), maxRunsPerMonth? (1..100000 or null) }`.
  `null` removes an override. Unknown user gives `404`. Disabling yourself gives `400 cannot_disable_self`.
- `getHealth`: users, checks, runs and failures in the last 24 h, failure rate %, queue depth,
  dead-letter count, last dispatcher run (from the heartbeat).
- `getUsage`: counters per user for this month.

### `src/api/server.ts` (local only)
- `startDevServer({ api, env, port })` **throws** unless `env.DEV_AUTH === "true"` (exactly that).
  It listens on `127.0.0.1` only, so other machines cannot reach the fake-login server.
- `toApiEvent(req, body)` builds the API Gateway event. `devClaimsFromHeader("alice:user")` gives
  `{ sub: "alice", email: "alice@example.com", "cognito:groups": "user" }`.
- Bodies over 1 MB get `413`.
- `main()` (what `npm run dev` runs) prints a warning banner, seeds `alice`, `bob` (users) and
  `root` (admin), and runs dispatcher + worker **every minute**, standing in for the EventBridge
  timer, so you see real results locally. Alerts are printed to the console.

### Changed core files: the two fixes
- **Result key = check + slot** (`store.putResult` replaces an existing result for the same slot).
- **Worker** (`processJob`):
  1. if a result for this check + slot already exists, this job was already done, so delete it and stop;
  2. run the check;
  3. count the run, send the alert if it failed;
  4. **save the result** (this is the "done" marker for step 1);
  5. delete the job.
- **Dispatcher** writes a heartbeat `{ name: "dispatcher", at, details: { slot, due, queued, skipped } }`.

---

## 3. Walk-through: alice creates a check, bob tries to read it, admin disables bob

Server: `DEV_AUTH=true npm run dev` (these are real responses; ids shortened).

**1. Alice creates a check.**
```
POST /checks
x-dev-user: alice:user
{"name":"Example home","url":"https://example.com/",
 "rules":[{"type":"status-equals","status":200},{"type":"body-contains","text":"Example Domain"}],
 "intervalMinutes":5}
```
What happens inside: the dev server turns the header into claims `{sub:"alice", …}`. Then
`requireActiveUser` accepts alice (group `user`, not disabled). The body passes zod, alice has
0 of 10 checks, and `assertSafeTarget` resolves `example.com` to public IPs. The check is saved
with `userId: "alice"` taken **from the claims**, and alice's `checks` counter goes to 1.
```
201
{"check":{"name":"Example home","url":"https://example.com/","method":"GET","rules":[…],
 "intervalMinutes":5,"id":"e5e699b5-…","userId":"alice","nextRunAt":"2026-12-04T12:34:19.032Z",
 "paused":false,"createdAt":"2026-12-04T12:34:19.032Z"}}
```

**2. Bob tries to read it, using alice's id.**
```
GET /checks/e5e699b5-…
x-dev-user: bob:user
```
Inside: `loadOwnCheck(store, "bob", "e5e699b5-…")` looks up the key `bob#e5e699b5-…`, which does
not exist. Bob's id is part of the key, so alice's check is never even read.
```
404
{"error":{"code":"check_not_found","message":"Check not found"}}
```
This is byte-for-byte what bob gets for `GET /checks/made-up-id`. Bob cannot tell whether the id
exists. PATCH, DELETE, `/results` and `/stats` behave the same way.

**3. The admin looks at users and disables bob.**
```
GET /admin/users
x-dev-user: root:admin
```
```
200
{"users":[{"userId":"alice","email":"alice@example.com","disabled":false,"checkCount":1,
  "runsThisMonth":0,"alertsThisMonth":0,"limits":{"maxChecks":10,"maxRunsPerMonth":20000},"limitOverrides":{}},
 {"userId":"bob",…},{"userId":"root",…}]}
```
The admin sees that alice has 1 check, but not its name or URL.
```
PATCH /admin/users/bob
x-dev-user: root:admin
{"disabled":true}
```
```
200
{"user":{"userId":"bob","email":"bob@example.com","disabled":true,"checkCount":0, …}}
```

**4. Bob tries again.**
```
GET /checks
x-dev-user: bob:user
```
```
403
{"error":{"code":"account_disabled","message":"Your account is disabled. Contact an admin."}}
```
From now on the dispatcher also skips bob's checks (Phase 1 rule `owner-disabled`).

**5. Alice tries an admin route.**
```
GET /admin/users
x-dev-user: alice:user
```
```
403
{"error":{"code":"forbidden","message":"Admin access required"}}
```

---

## 4. Which file becomes which AWS piece in Phase 3

| Phase 2 file | Phase 3 on AWS | What changes |
|---|---|---|
| `app.ts`, `router.ts`, `checks.ts`, `me.ts`, `admin.ts`, `http.ts` | **One API Lambda** behind **API Gateway** (REST API, one `{proxy+}` route) | Nothing. A small `lambda.ts` exports `handler = createApi(awsDeps)` |
| Claims read in `auth.ts` | **Cognito User Pool** + API Gateway **Cognito authorizer** | The authorizer checks the login token and fills `requestContext.authorizer.claims`; `auth.ts` stays the same |
| Groups `user` / `admin` | **Cognito groups** | Created in Terraform; root is added to `admin` |
| `server.ts` dev login (`x-dev-user`, `DEV_AUTH`) | **Removed**: not deployed | API Gateway ignores that header; without a valid token the authorizer answers 401 before our code runs |
| `ensureActiveAccount` auto-create | Same code, or a Cognito "post confirmation" trigger | Optional |
| `context.ts` deps | `DynamoStore`, `SqsQueue` classes | `depth()` = SQS `GetQueueAttributes`; heartbeat = one DynamoDB item |
| `countResultsSince` (admin health) | DynamoDB query/scan, later CloudWatch metrics (Phase 7) | Implementation only |
| Dev server's 1-minute `setInterval` | **EventBridge** timer, dispatcher Lambda, **SQS**, runner Lambda (Phase 4) | Not in the API Lambda |
| `x-request-id` / `requestId` | API Gateway's own request id (`requestContext.requestId`) | Already read from the event |

---

## 5. Route table

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/templates` | user, admin | the 4 templates |
| POST | `/checks` | user, admin | own check; rules or `templateId`; limit 409; SSRF 400 |
| GET | `/checks` | user, admin | own checks + latest result + 24 h uptime |
| GET | `/checks/{id}` | owner only | others get 404 |
| PATCH | `/checks/{id}` | owner only | `name`, `url`, `rules`, `intervalMinutes`, `paused` |
| DELETE | `/checks/{id}` | owner only | 204 |
| GET | `/checks/{id}/results?limit=` | owner only | default 50, max 200 |
| GET | `/checks/{id}/stats?hours=` | owner only | default 24, 1..720 |
| GET | `/me/usage` | user, admin | own counters + effective limits |
| GET | `/admin/users` | admin | counts, flags, limits |
| PATCH | `/admin/users/{id}` | admin | `disabled`, `maxChecks`, `maxRunsPerMonth` |
| GET | `/admin/health` | admin | totals, queue, DLQ, last dispatcher run |
| GET | `/admin/usage` | admin | this month per user |

No claims: 401 everywhere. Disabled account: 403 everywhere. "user, admin" means anyone signed in,
working on **their own** data. An admin's own checks are as private as anyone else's.

---

## 6. Tests and what they prove

`npm test` runs all 204; `npm run test:api` runs the 95 API tests.

| File | Tests | What it proves |
|---|---|---|
| `api/foundation.spec.ts` | 17 | Claims are the only identity: 7 kinds of missing/bad claims give 401; groups parse in all 3 AWS formats; 403 for no group and for user→admin; broken JSON and wrong shapes give readable 400s; `?limit` defaults, clamps and rejects junk; path matching; 404 vs 405; `x-request-id` always set; **an unexpected error gives a generic 500 with no secret and no stack, and the log line has the request id and the real message**. |
| `api/checks.spec.ts` | 26 | Create happy path (owner from claims, due now, counter +1); `userId` in the body is rejected; template creation; template errors; 6 invalid bodies, including ftp URLs; 4 private addresses (10/8, 127/8, metadata, `localhost` via DNS) rejected at save time; the 11th check gets the exact 409 message; deleting frees a slot; list/get/patch/delete own checks; PATCH rejects unknown fields and re-checks a changed URL; 401 without claims; a disabled user gets 403 on every route and cannot delete; the user record is created on first request. |
| `api/isolation.spec.ts` | 8 | Bob's GET, PATCH, DELETE, results and stats on alice's check are the **byte-identical** 404 of a missing id; bob's attempts change nothing; an admin gets the same 404 on user routes; odd/encoded ids also 404. |
| `api/results-usage.spec.ts` | 8 | With real runs against the fixture server: results shape and newest-first order; limit clamp and 400s; stats shape and 24 h default; `hours` bounds; `GET /checks` shows latest result and uptime; **a paused check is not dispatched**; templates; `/me/usage` numbers (and bob sees only his own). |
| `api/admin.spec.ts` | 25 | Each admin route: 401 without claims, 403 for a user, 200 for admin; user list numbers; **no admin response contains check names, URLs, a secret query token, reasons or check ids**; disable/re-enable; a disabled user's checks are not run; a limit override raises the check limit and `null` removes it; a run override is used by the dispatcher; 9 invalid patches give 400; unknown user 404; no self-disable; health before/after a dispatch + worker run (exact numbers); queue depth; admin usage. |
| `api/server.spec.ts` | 11 | Over real HTTP with Playwright `request`: 401 + error shape + request id; malformed dev header 401; alice creates, bob 404, admin sees only counts; user on admin route 403; query strings arrive like API Gateway sends them; 404/405; 413 for >1 MB; **`startDevServer` refuses unless `DEV_AUTH` is exactly `"true"`**; the real `npm run dev` entry point exits with code 1 without it, and starts (printing the warning) with it. |
| `worker.spec.ts` (+2) | 8 | **A job delivered twice leaves exactly one result, one run and one alert**; the result carries the job's slot. |
| `store.spec.ts` (+5) | 16 | Same slot replaces the result; recent results newest first; cross-user totals; heartbeats; counters never negative. |
| `dispatcher.spec.ts` (+1), `queue.spec.ts` | 13, 5 | Heartbeat recorded with counts; `deadLetterCount()`. |

All Phase 1 tests still pass (moved from `size()` to `depth()`; test results get a slot).

---

## 7. Design decisions and trade-offs

1. **Isolation returns 404, not 403.** A 403 says "this exists, but it isn't yours", which lets
   an attacker discover valid ids by trying them. Returning the *same* 404 as a missing id
   leaks nothing. The check is also built into the lookup key (`userId + checkId`), so there is no
   "load, then compare owner" step that someone could forget.
2. **Identity only from claims.** Bodies, query strings and paths are written by the caller.
   Claims are put on the event by the authorizer after it checks the login token. Even if `.strict()` were removed, a
   `userId` in the body would be ignored, because handlers never read it.
3. **Admins see counts, not content.** Least privilege: managing accounts does not need anyone's
   URLs (which may contain tokens) or results. If an admin account is stolen, customer data is not.
4. **Results keyed by check + slot.** There is at most one run per check per 5-minute slot, so
   `checkId + slot` is a natural unique key. A retried or duplicated job *replaces* its result
   instead of adding a copy. In DynamoDB this is just the sort key, at no extra cost.
5. **Worker order: alert, then save the result.** The saved result is the "already done" marker.
   If the worker crashes between the alert and the save, the retry alerts again: a rare **duplicate
   alert**. The other order could **lose** the alert instead. For a monitoring product a missed alert
   is worse. Two workers running the *same* job at the *same* moment could still both alert. In
   DynamoDB, a conditional write ("only if not exists") closes that gap (Phase 4).
6. **SSRF check at save time *and* run time.** Save time gives instant feedback. Run time is still
   needed because DNS answers can change later. DNS rebinding remains a known gap for the runner phase.
7. **Limit check race.** Two `POST /checks` at the same instant could both see 9 checks and
   create 11. That is acceptable at this scale. Phase 3 can use a DynamoDB conditional counter.
8. **Disabled = blocked everywhere**, including reads. Simple and clear. The dispatcher also skips
   their checks. Data is kept, so re-enabling restores everything.
9. **Auto-create the user record on first request.** No separate sign-up step in our API.
10. **No framework (Express etc.).** A router of about 100 lines keeps the event shape exactly like API
    Gateway's and adds no dependencies. A framework would also need an adapter to run on Lambda.
11. **`limit` is clamped, `hours` is rejected.** Asking for "too many results" has an obvious safe
    answer (give the maximum). Asking for 1000 hours of stats is more likely a mistake.
12. **Simple, not yet efficient.** `GET /checks` does 2 store reads per check (fine for 10
    checks). Admin health reads every user and result from the last 24 h. Both need better queries or
    counters at scale (Phase 3/7).
13. **Usage `checks` counter vs current count.** `/me/usage` shows how many checks you have now
    (what the limit uses). The monthly counter (`checksAddedThisMonth` in admin usage) is net adds this month.
14. Not yet: CORS headers (needed in Phase 5 for web pages), deleting a check leaves its results until the 30-day expiry (unreachable through the API).

---

## 8. Questions a jury might ask

**Q1. Why 404 and not 403 when bob asks for alice's check?**
403 confirms the id exists. Identical 404s give an attacker nothing to learn, and the tests compare
the two responses byte for byte.

**Q2. Where does the user id come from, and why can't I fake it?**
Only from `requestContext.authorizer.claims.sub`. In AWS, API Gateway's Cognito authorizer writes
that after checking the token's signature. The client cannot write it. Handlers never read ids from
the body, query or path.

**Q3. The dev server lets anyone be anyone. How do you keep that out of production?**
It refuses to start unless `DEV_AUTH=true` (tested, including the real `npm run dev`). It listens
only on 127.0.0.1, it is not part of the Lambda, and API Gateway does not use that header. In Phase 3
the authorizer rejects requests without a valid Cognito token before our code runs.

**Q4. Can an admin read a customer's check?**
No. Admin routes return counts, flags and limits. A test scans every admin response for check names,
URLs, a secret token in a URL, failure reasons and check ids. User routes give the admin the same
404 as anyone else.

**Q5. What if SQS delivers the same job twice?**
The second delivery finds a result for that check + slot and stops: no run, no count, no alert.
The test sends the same job twice and asserts 1 result, 1 run, 1 alert.

**Q6. How will this code run on Lambda without changes?**
Handlers already take an API Gateway proxy event and return `{statusCode, headers, body}`. The
Lambda entry is `handler = createApi({ store: dynamoStore, queue: sqsQueue })`. The dev server is
only a translator from HTTP to that event.

**Q7. What does a user see when something unexpected breaks?**
`500 {"error":{"code":"internal_error","message":"Something went wrong. Please quote request id …"}}`.
No stack trace, no internal message. The log line has the same request id and the real error, so
support can find it. A test injects an error containing a fake password and checks it doesn't leak.

**Q8. How do you stop one user from using up the free tier?**
Default 10 checks and 20,000 runs per month. Admin overrides are bounded (max 100 checks, 100,000
runs). The 11th check gets a clear 409, the dispatcher stops at the run limit, and check
responses are capped at 1 MB with a 10 s timeout (Phase 1).

---

## 9. What to check yourself before moving on

1. Run `npm run typecheck`, `npm test` (204) and `npm run test:api` (95).
2. Run `npm run dev` **without** `DEV_AUTH` and read the refusal. Then run it with `DEV_AUTH=true`.
   In another Git Bash window, run `bash scripts/curl-examples.sh` (it takes about 70 s because it
   waits for the 1-minute scheduler) and compare with [api-examples.md](api-examples.md).
3. Repeat section 3's walk-through by hand with curl. Then try bob creating a check, and alice
   doing `PATCH /checks/<bob's id>`.
4. **Break it on purpose #1 (isolation).** In `src/api/checks.ts`, `loadOwnCheck`, change the
   message `"Check not found"` to `` `Check ${checkId} not found` ``. Run `npm run test:api`. The
   isolation tests still compare a missing id with alice's id, so look at *which* assertions fail and why.
   Then make the change worse: in `getCheck`, look the check up through *every user*. Write that
   with `store.listUsers()` + `getCheck` (as a careless developer might) and watch
   `isolation.spec.ts` go red. Undo both.
5. **Break it on purpose #2 (duplicates).** In `src/core/worker.ts`, comment out the
   `if (await store.getResult(...))` block. Run `npx playwright test tests/worker.spec.ts`. The
   duplicate test fails (the second job now says `failed` instead of `skipped`). Delete the
   outcome assertion for a moment and run again: you will see **1 result** (the slot key worked)
   but **2 runs and 2 alerts**. That shows why *both* fixes are needed. Undo everything.
6. **Break it on purpose #3 (optional).** In `checks.ts`, remove `.strict()` from
   `CreateFromInputSchema`. The test "a userId in the body is rejected" fails, because the answer is
   now 201 instead of 400. With the dev server, POST a check with `"userId":"bob"` as alice, then
   `GET /checks` as bob: bob still has none, because the owner always comes from the claims. Undo it.
7. Read section 7 and decide whether you accept "rare duplicate alert instead of a missed alert".
8. `git log --oneline`: one small commit per step. `git ls-files`: no secrets.
9. For Phase 3 you will need an AWS account, the AWS CLI and Terraform installed, and a budget
   alarm set. Do not start that until you are ready.
