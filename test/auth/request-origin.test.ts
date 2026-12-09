import { describe, expect, it } from "vitest";
import { isSameOriginRequest } from "../../src/auth/request-origin";

const REQUEST_URL = "https://mola.example.workers.dev/api/v1/x";

function check(method: string, headers: Record<string, string> = {}): boolean {
  return isSameOriginRequest(new Request(REQUEST_URL, { method, headers }));
}

describe("isSameOriginRequest", () => {
  it.each(["GET", "HEAD"])("allows %s without headers", (method) => {
    expect(check(method)).toBe(true);
  });

  it.each(["POST", "PUT", "PATCH", "DELETE", "OPTIONS"])(
    "allows %s with Sec-Fetch-Site: same-origin",
    (method) => {
      expect(check(method, { "Sec-Fetch-Site": "same-origin" })).toBe(true);
    },
  );

  it.each(["same-site", "cross-site", "none"])(
    "refuses Sec-Fetch-Site: %s",
    (value) => {
      expect(check("POST", { "Sec-Fetch-Site": value })).toBe(false);
    },
  );

  it("refuses Sec-Fetch-Site: cross-site even with a matching Origin", () => {
    expect(
      check("POST", {
        "Sec-Fetch-Site": "cross-site",
        Origin: "https://mola.example.workers.dev",
      }),
    ).toBe(false);
  });

  it("allows a matching Origin without Sec-Fetch-Site", () => {
    expect(check("POST", { Origin: "https://mola.example.workers.dev" })).toBe(
      true,
    );
  });

  it.each([
    ["a different scheme", "http://mola.example.workers.dev"],
    ["a different port", "https://mola.example.workers.dev:8443"],
    ["a different host", "https://mola.example.workers.dev.attacker.test"],
    ["another Worker of the same account", "https://other.example.workers.dev"],
  ])("refuses an Origin with %s without Sec-Fetch-Site", (_, origin) => {
    expect(check("POST", { Origin: origin })).toBe(false);
  });

  it("refuses Origin: null without Sec-Fetch-Site", () => {
    expect(check("POST", { Origin: "null" })).toBe(false);
  });

  it("refuses a request with neither Sec-Fetch-Site nor Origin", () => {
    expect(check("POST")).toBe(false);
  });
});
