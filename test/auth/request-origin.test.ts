import { describe, expect, it } from "vitest";
import { isSameOriginRequest } from "../../src/auth/request-origin";

const REQUEST_URL = "https://mola.example.workers.dev/api/v1/x";

function check(method: string, headers: Record<string, string> = {}): boolean {
  return isSameOriginRequest(new Request(REQUEST_URL, { method, headers }));
}

describe("isSameOriginRequest", () => {
  it.each(["GET", "HEAD"])("%s はヘッダーがなくても通す", (method) => {
    expect(check(method)).toBe(true);
  });

  it.each(["POST", "PUT", "PATCH", "DELETE", "OPTIONS"])(
    "%s で Sec-Fetch-Site: same-origin なら通す",
    (method) => {
      expect(check(method, { "Sec-Fetch-Site": "same-origin" })).toBe(true);
    },
  );

  it.each(["same-site", "cross-site", "none"])(
    "Sec-Fetch-Site: %s なら通さない",
    (value) => {
      expect(check("POST", { "Sec-Fetch-Site": value })).toBe(false);
    },
  );

  it("Sec-Fetch-Site: cross-site なら Origin が一致していても通さない", () => {
    expect(
      check("POST", {
        "Sec-Fetch-Site": "cross-site",
        Origin: "https://mola.example.workers.dev",
      }),
    ).toBe(false);
  });

  it("Sec-Fetch-Site がなく Origin が一致すれば通す", () => {
    expect(check("POST", { Origin: "https://mola.example.workers.dev" })).toBe(
      true,
    );
  });

  it.each([
    ["スキーム違い", "http://mola.example.workers.dev"],
    ["ポート違い", "https://mola.example.workers.dev:8443"],
    ["ホスト違い", "https://mola.example.workers.dev.attacker.test"],
    ["同じアカウントの別の Worker", "https://other.example.workers.dev"],
  ])("Sec-Fetch-Site がなく Origin が%sなら通さない", (_, origin) => {
    expect(check("POST", { Origin: origin })).toBe(false);
  });

  it("Sec-Fetch-Site がなく Origin: null なら通さない", () => {
    expect(check("POST", { Origin: "null" })).toBe(false);
  });

  it("Sec-Fetch-Site も Origin もなければ通さない", () => {
    expect(check("POST")).toBe(false);
  });
});
