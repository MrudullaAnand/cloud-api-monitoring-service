#!/usr/bin/env bash
# Runs every example from docs/api-examples.md against a running dev server.
# 1) In one terminal:  DEV_AUTH=true npm run dev
# 2) In another (Git Bash): bash scripts/curl-examples.sh
# Needs internet access (the example check calls https://example.com/).
API=http://127.0.0.1:3000
show() { echo; echo "### $1"; shift; "$@" -s -w '\n[HTTP %{http_code}]\n'; }

show "GET /templates" curl $API/templates -H "x-dev-user: alice:user"
show "POST /checks (rules)" curl -X POST $API/checks -H "x-dev-user: alice:user" -H "content-type: application/json" \
  -d '{"name":"Example home","url":"https://example.com/","rules":[{"type":"status-equals","status":200},{"type":"body-contains","text":"Example Domain"}],"intervalMinutes":5}'
CHECK_ID=$(curl -s $API/checks -H "x-dev-user: alice:user" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).checks[0].id))')
echo "CHECK_ID=$CHECK_ID"
show "POST /checks (template)" curl -X POST $API/checks -H "x-dev-user: alice:user" -H "content-type: application/json" \
  -d '{"templateId":"health-check","name":"Example health","url":"https://example.com/"}'
show "GET /checks" curl $API/checks -H "x-dev-user: alice:user"
show "GET /checks/{id}" curl $API/checks/$CHECK_ID -H "x-dev-user: alice:user"
show "PATCH /checks/{id}" curl -X PATCH $API/checks/$CHECK_ID -H "x-dev-user: alice:user" -H "content-type: application/json" -d '{"name":"Example home page","intervalMinutes":10}'
show "GET /checks/{id} as bob" curl $API/checks/$CHECK_ID -H "x-dev-user: bob:user"
show "GET /me/usage" curl $API/me/usage -H "x-dev-user: alice:user"
show "GET /admin/users" curl $API/admin/users -H "x-dev-user: root:admin"
show "PATCH /admin/users/bob" curl -X PATCH $API/admin/users/bob -H "x-dev-user: root:admin" -H "content-type: application/json" -d '{"disabled":true,"maxChecks":20}'
show "bob after disable" curl $API/checks -H "x-dev-user: bob:user"
show "admin as user" curl $API/admin/users -H "x-dev-user: alice:user"
show "no header" curl $API/checks
show "bad body" curl -X POST $API/checks -H "x-dev-user: alice:user" -H "content-type: application/json" -d '{"name":"x","url":"http://169.254.169.254/","rules":[{"type":"status-equals","status":200}],"intervalMinutes":5}'
show "admin usage" curl $API/admin/usage -H "x-dev-user: root:admin"
echo "waiting 65s for the scheduler tick..."; sleep 65
show "GET /checks/{id}/results" curl "$API/checks/$CHECK_ID/results?limit=5" -H "x-dev-user: alice:user"
show "GET /checks/{id}/stats" curl "$API/checks/$CHECK_ID/stats?hours=24" -H "x-dev-user: alice:user"
show "GET /admin/health" curl $API/admin/health -H "x-dev-user: root:admin"
show "DELETE /checks/{id}" curl -X DELETE $API/checks/$CHECK_ID -H "x-dev-user: alice:user"
show "GET after delete" curl $API/checks/$CHECK_ID -H "x-dev-user: alice:user"
