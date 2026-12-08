// Plain Node tests of the browser's error normaliser and field-error parser (web/src/errors.ts).
import { expect, test } from "@playwright/test";
import { ApiFailure, fieldErrors, normaliseError, SLOW_DOWN_MESSAGE } from "../web/src/errors.js";

test.describe("normaliseError", () => {
  test("reads our shape { error: { code, message } }", () => {
    expect(normaliseError(409, { error: { code: "check_limit_reached", message: "Check limit reached (10)." } })).toEqual({
      status: 409,
      code: "check_limit_reached",
      message: "Check limit reached (10).",
    });
  });

  test("reads API Gateway's shape { message } and picks a code from the status", () => {
    expect(normaliseError(401, { message: "Unauthorized" })).toMatchObject({ code: "unauthorized", message: /session has expired/ });
    expect(normaliseError(404, { message: "Not Found" })).toEqual({ status: 404, code: "not_found", message: "Not found." });
    expect(normaliseError(429, { message: "Too Many Requests" })).toMatchObject({ code: "too_many_requests", message: SLOW_DOWN_MESSAGE });
    expect(normaliseError(504, { message: "Endpoint request timed out" })).toMatchObject({ code: "server_error" });
  });

  test("429 says slow down whatever the body", () => {
    expect(normaliseError(429, { error: { code: "x", message: "y" } }).message).toBe(SLOW_DOWN_MESSAGE);
    expect(normaliseError(429, "<html>throttled</html>").message).toBe(SLOW_DOWN_MESSAGE);
  });

  test("odd bodies (text, null, wrong types) do not crash and never leak raw HTML", () => {
    expect(normaliseError(502, "<html>Bad gateway</html>")).toMatchObject({ code: "server_error", message: /Something went wrong/ });
    expect(normaliseError(400, null)).toMatchObject({ code: "bad_request", message: "Request failed (HTTP 400)." });
    expect(normaliseError(400, { error: { code: 1, message: null } })).toMatchObject({ code: "bad_request" });
    expect(normaliseError(418, { message: "short and stout" })).toEqual({ status: 418, code: "http_418", message: "Request failed: short and stout" });
  });

  test("check_not_found gets a friendlier message", () => {
    expect(normaliseError(404, { error: { code: "check_not_found", message: "Check not found" } }).message).toBe("Check not found. It may have been deleted.");
  });
});

test.describe("fieldErrors", () => {
  const failure = (code: string, message: string) => new ApiFailure({ status: 400, code, message });

  test("splits the API's validation message into fields", () => {
    expect(fieldErrors(failure("validation_error", "name: Too small; rules.0.status: Too big; body: Send at least one field"))).toEqual({
      name: "Too small",
      "rules.0.status": "Too big",
      "": "Send at least one field",
    });
  });

  test("joins two messages for the same field and keeps text without a field", () => {
    expect(fieldErrors(failure("validation_error", "url: Invalid URL; url: Too long; something odd"))).toEqual({
      url: "Invalid URL; Too long",
      "": "something odd",
    });
  });

  test("unsafe and unresolvable URLs belong to the url field; other codes to the form", () => {
    expect(fieldErrors(failure("unsafe_url", "Private address"))).toEqual({ url: "Private address" });
    expect(fieldErrors(failure("unresolvable_url", "No such host"))).toEqual({ url: "No such host" });
    expect(fieldErrors(failure("invalid_json", "Request body must be valid JSON"))).toEqual({ "": "Request body must be valid JSON" });
  });
});
