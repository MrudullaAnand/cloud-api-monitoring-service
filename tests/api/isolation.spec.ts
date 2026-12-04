// Tenant isolation: the most important rule of the API.
// Asking for someone else's check must look EXACTLY like asking for a check that does not exist.
import { test, expect } from "@playwright/test";
import { makeTestApi, VALID_CHECK } from "./helpers.js";

const NOT_FOUND = { error: { code: "check_not_found", message: "Check not found" } };

const attempts = [
  ["GET", "/checks/{id}", undefined],
  ["PATCH", "/checks/{id}", { name: "hacked", url: "https://93.184.215.14/evil" }],
  ["DELETE", "/checks/{id}", undefined],
  ["GET", "/checks/{id}/results", undefined],
  ["GET", "/checks/{id}/stats", undefined],
] as const;

test.describe("tenant isolation", () => {
  for (const [method, pathTemplate, body] of attempts) {
    test(`bob: ${method} ${pathTemplate} on alice's check is the same 404 as a missing id`, async () => {
      const { call } = makeTestApi();
      const created = await call("POST", "/checks", { as: "alice", body: VALID_CHECK });
      const aliceId = created.body.check.id;

      const other = await call(method, pathTemplate.replace("{id}", aliceId), { as: "bob", body });
      const missing = await call(method, pathTemplate.replace("{id}", "does-not-exist"), { as: "bob", body });

      expect(other.status).toBe(404);
      expect(other.body).toEqual(NOT_FOUND);
      expect(other.raw).toBe(missing.raw); // byte-for-byte identical
      expect(other.status).toBe(missing.status);
    });
  }

  test("bob's PATCH and DELETE attempts leave alice's check untouched", async () => {
    const { call } = makeTestApi();
    await call("POST", "/checks", { as: "alice", body: VALID_CHECK });
    await call("PATCH", "/checks/chk-1", { as: "bob", body: { name: "hacked" } });
    await call("DELETE", "/checks/chk-1", { as: "bob" });
    const res = await call("GET", "/checks/chk-1", { as: "alice" });
    expect(res.status).toBe(200);
    expect(res.body.check.name).toBe("Homepage");
  });

  test("an admin is not a back door: user routes still only show the admin's own checks", async () => {
    const { call } = makeTestApi();
    await call("POST", "/checks", { as: "alice", body: VALID_CHECK });
    const res = await call("GET", "/checks/chk-1", { as: "root" });
    expect(res.status).toBe(404);
    expect(res.body).toEqual(NOT_FOUND);
    expect((await call("GET", "/checks", { as: "root" })).body.checks).toEqual([]);
  });

  test("odd ids (path tricks, encoded characters) get the same 404", async () => {
    const { call } = makeTestApi();
    await call("POST", "/checks", { as: "alice", body: VALID_CHECK });
    for (const id of ["..%2Fchk-1", "chk-1%23x", "%E0%A4%A", "a".repeat(65)]) {
      const res = await call("GET", `/checks/${id}`, { as: "bob" });
      expect(res.status, id).toBe(404);
    }
  });
});
