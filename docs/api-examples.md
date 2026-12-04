# API examples (local dev server)

Every example below was run against `npm run dev` and the responses are real (JSON pretty-printed,
long ids shortened). To re-run all of them in one go: `bash scripts/curl-examples.sh`.

## Start the server

```bash
# Git Bash / macOS / Linux
DEV_AUTH=true npm run dev

# PowerShell
$env:DEV_AUTH="true"; npm run dev
```

Without `DEV_AUTH=true` the server refuses to start (exit code 1).

**Fake login (local only):** the header `x-dev-user: <userId>:<group>` picks who you are.
Seeded accounts: `alice:user`, `bob:user`, `root:admin`. In AWS (Phase 3) this header is ignored, and
the identity comes from the Cognito login token instead.

The examples use bash syntax (Git Bash on Windows works). In PowerShell, call `curl.exe` (not
`curl`, which is an alias for `Invoke-WebRequest`) and put JSON bodies in a file: `-d "@body.json"`.

```bash
API=http://127.0.0.1:3000
```

Every error has the same shape: `{ "error": { "code": "...", "message": "..." } }`.
Every response has an `x-request-id` header (add `-i` to curl to see headers).

---

## User routes

### GET /templates
```bash
curl $API/templates -H "x-dev-user: alice:user"
```
```json
200
{ "templates": [
  { "id": "health-check", "title": "Health check", "description": "Status is 200 and the response arrives in under 500 ms.", "needsJsonField": false },
  { "id": "json-field-equals", "title": "JSON field equals value", "description": "Status is 200 and a JSON field has the expected value.", "needsJsonField": true },
  { "id": "fast-response", "title": "Fast response", "description": "The response arrives in under 1 second.", "needsJsonField": false },
  { "id": "auth-endpoint", "title": "Auth endpoint", "description": "Without a token the endpoint answers 401, so it is really protected.", "needsJsonField": false }
] }
```

### POST /checks (with your own rules)
```bash
curl -X POST $API/checks -H "x-dev-user: alice:user" -H "content-type: application/json" \
  -d '{"name":"Example home","url":"https://example.com/","rules":[{"type":"status-equals","status":200},{"type":"body-contains","text":"Example Domain"}],"intervalMinutes":5}'
```
```json
201
{ "check": {
  "name": "Example home", "url": "https://example.com/", "method": "GET",
  "rules": [ { "type": "status-equals", "status": 200 }, { "type": "body-contains", "text": "Example Domain" } ],
  "intervalMinutes": 5, "id": "e5e699b5-…", "userId": "alice",
  "nextRunAt": "2026-12-04T12:34:19.032Z", "paused": false, "createdAt": "2026-12-04T12:34:19.032Z"
} }
```
Save the id for the next examples: `CHECK_ID=e5e699b5-…` (use your own id).

### POST /checks (from a template)
```bash
curl -X POST $API/checks -H "x-dev-user: alice:user" -H "content-type: application/json" \
  -d '{"templateId":"health-check","name":"Example health","url":"https://example.com/"}'
```
```json
201
{ "check": { "name": "Example health", "url": "https://example.com/",
  "rules": [ { "type": "status-equals", "status": 200 }, { "type": "max-response-ms", "ms": 500 } ],
  "intervalMinutes": 5, "id": "2877a0d0-…", "userId": "alice", "paused": false, … } }
```
For `json-field-equals`, also send `"field": "status", "value": "up"`.

Errors you can try:
```bash
# private / metadata address -> 400 unsafe_url
curl -X POST $API/checks -H "x-dev-user: alice:user" -H "content-type: application/json" \
  -d '{"name":"x","url":"http://169.254.169.254/","rules":[{"type":"status-equals","status":200}],"intervalMinutes":5}'
```
```json
400
{ "error": { "code": "unsafe_url", "message": "Blocked target \"169.254.169.254\": address 169.254.169.254 is link-local (cloud metadata range) and is never allowed" } }
```
Other errors: an invalid body gives `400 validation_error` (the message names the field, e.g.
`intervalMinutes: …`). The 11th check gives
`409 check_limit_reached` with the message "Check limit reached (10). Ask an admin to raise it."

### GET /checks
```bash
curl $API/checks -H "x-dev-user: alice:user"
```
```json
200
{ "checks": [
  { "name": "Example home", "url": "https://example.com/", "id": "e5e699b5-…", "paused": false, …,
    "latestResult": { "timestamp": "2026-12-04T12:35:16.305Z", "passed": true, "statusCode": 200, "responseMs": 341, "reason": null },
    "uptimePercent24h": 100 },
  { "name": "Example health", …, "latestResult": null, "uptimePercent24h": null }
] }
```
`latestResult` is `null` until the scheduler has run the check (about once a minute locally).

### GET /checks/{id}
```bash
curl $API/checks/$CHECK_ID -H "x-dev-user: alice:user"
```
```json
200
{ "check": { "name": "Example home", "url": "https://example.com/", "id": "e5e699b5-…", "userId": "alice", … } }
```
Another user asking for the same id (tenant isolation):
```bash
curl $API/checks/$CHECK_ID -H "x-dev-user: bob:user"
```
```json
404
{ "error": { "code": "check_not_found", "message": "Check not found" } }
```

### PATCH /checks/{id}
Fields you may change: `name`, `url`, `rules`, `intervalMinutes`, `paused`.
```bash
curl -X PATCH $API/checks/$CHECK_ID -H "x-dev-user: alice:user" -H "content-type: application/json" \
  -d '{"name":"Example home page","intervalMinutes":10}'
```
```json
200
{ "check": { "name": "Example home page", "intervalMinutes": 10, "id": "e5e699b5-…", … } }
```
Pause: `-d '{"paused":true}'`. Any other field (e.g. `userId`) gives `400 validation_error`.

### GET /checks/{id}/results?limit=
`limit` defaults to 50; values above 200 are cut to 200.
```bash
curl "$API/checks/$CHECK_ID/results?limit=5" -H "x-dev-user: alice:user"
```
```json
200
{ "checkId": "e5e699b5-…", "limit": 5, "results": [
  { "checkId": "e5e699b5-…", "userId": "alice", "timestamp": "2026-12-04T12:35:16.305Z",
    "slot": "2026-12-04T12:35:00.000Z", "passed": true, "statusCode": 200, "responseMs": 341,
    "reason": null, "correlationId": "ec571b31-…", "expiresAt": 1798979716 }
] }
```

### GET /checks/{id}/stats?hours=
`hours` defaults to 24, allowed 1..720 (30 days).
```bash
curl "$API/checks/$CHECK_ID/stats?hours=24" -H "x-dev-user: alice:user"
```
```json
200
{ "hours": 24, "checkId": "e5e699b5-…", "from": "2026-12-03T12:35:25.420Z", "to": "2026-12-04T12:35:25.420Z",
  "total": 1, "passed": 1, "failed": 0, "uptimePercent": 100, "avgResponseMs": 341,
  "series": [ { "timestamp": "2026-12-04T12:35:16.305Z", "responseMs": 341, "passed": true } ] }
```

### DELETE /checks/{id}
```bash
curl -i -X DELETE $API/checks/$CHECK_ID -H "x-dev-user: alice:user"
```
```
HTTP/1.1 204 No Content
```
A second `GET` of the same id now gives `404 check_not_found`.

### GET /me/usage
```bash
curl $API/me/usage -H "x-dev-user: alice:user"
```
```json
200
{ "month": "2026-12", "checks": 2, "runs": 0, "alerts": 0, "limits": { "maxChecks": 10, "maxRunsPerMonth": 20000 } }
```

---

## Admin routes

A normal user on any admin route:
```bash
curl $API/admin/users -H "x-dev-user: alice:user"
```
```json
403
{ "error": { "code": "forbidden", "message": "Admin access required" } }
```
No header at all on any route:
```bash
curl $API/checks
```
```json
401
{ "error": { "code": "unauthorized", "message": "Sign in required" } }
```

### GET /admin/users
```bash
curl $API/admin/users -H "x-dev-user: root:admin"
```
```json
200
{ "users": [
  { "userId": "alice", "email": "alice@example.com", "disabled": false, "checkCount": 2,
    "runsThisMonth": 0, "alertsThisMonth": 0, "limits": { "maxChecks": 10, "maxRunsPerMonth": 20000 }, "limitOverrides": {} },
  { "userId": "bob", … },
  { "userId": "root", … }
] }
```
Counts, flags and limits only. No check names or URLs.

### PATCH /admin/users/{id}
Body fields (all optional, at least one): `disabled` (true/false), `maxChecks` (1..100 or `null`
to remove the override), `maxRunsPerMonth` (1..100000 or `null`).
```bash
curl -X PATCH $API/admin/users/bob -H "x-dev-user: root:admin" -H "content-type: application/json" \
  -d '{"disabled":true,"maxChecks":20}'
```
```json
200
{ "user": { "userId": "bob", "email": "bob@example.com", "disabled": true, "checkCount": 0,
  "runsThisMonth": 0, "alertsThisMonth": 0, "limits": { "maxChecks": 20, "maxRunsPerMonth": 20000 },
  "limitOverrides": { "maxChecks": 20 } } }
```
Bob is now blocked:
```bash
curl $API/checks -H "x-dev-user: bob:user"
```
```json
403
{ "error": { "code": "account_disabled", "message": "Your account is disabled. Contact an admin." } }
```
Unknown user: `404 user_not_found`. Disabling yourself: `400 cannot_disable_self`.

### GET /admin/health
```bash
curl $API/admin/health -H "x-dev-user: root:admin"
```
```json
200
{ "users": 3, "checks": 2, "runsLast24h": 2, "failuresLast24h": 0, "failureRatePercent": 0,
  "queueDepth": 0, "deadLetters": 0,
  "lastDispatcherRun": { "at": "2026-12-04T12:35:16.299Z", "slot": "2026-12-04T12:35:00.000Z", "due": 2, "queued": 2, "skipped": 0 } }
```
`lastDispatcherRun` is `null` until the first scheduler tick (within one minute locally).

### GET /admin/usage
```bash
curl $API/admin/usage -H "x-dev-user: root:admin"
```
```json
200
{ "month": "2026-12", "users": [
  { "userId": "alice", "checksAddedThisMonth": 2, "runs": 0, "alerts": 0, "limits": { "maxChecks": 10, "maxRunsPerMonth": 20000 } },
  { "userId": "bob", "checksAddedThisMonth": 0, "runs": 0, "alerts": 0, "limits": { "maxChecks": 20, "maxRunsPerMonth": 20000 } },
  { "userId": "root", "checksAddedThisMonth": 0, "runs": 0, "alerts": 0, "limits": { "maxChecks": 10, "maxRunsPerMonth": 20000 } }
] }
```
