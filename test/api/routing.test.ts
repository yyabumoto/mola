import { describe, expect, it } from "vitest";
import { createSessionCookie, errorBody, request, sameOrigin } from "./helpers";

describe("paths that match no endpoint", () => {
  it.each(["/unknown", "/session/", "/artifactz"])(
    "answers %s with 404 not_found in the error format",
    async (path) => {
      const id = await createSessionCookie();
      const response = await request("GET", path, sameOrigin(id));
      expect(response.status).toBe(404);
      expect((await errorBody(response)).error.code).toBe("not_found");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    },
  );

  it("answers 401 before 404 when the request is not signed in", async () => {
    const response = await request("GET", "/unknown", {
      "Sec-Fetch-Site": "same-origin",
    });
    expect(response.status).toBe(401);
    expect((await errorBody(response)).error.code).toBe("unauthenticated");
  });
});

describe("methods a path does not accept", () => {
  it.each([
    ["GET", "/session"],
    ["POST", "/session"],
    ["PUT", "/sessions"],
    ["OPTIONS", "/session"],
  ])(
    "answers %s %s with 405 method_not_allowed and Allow: DELETE",
    async (method, path) => {
      const id = await createSessionCookie();
      const response = await request(method, path, sameOrigin(id));
      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toBe("DELETE");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect((await errorBody(response)).error.code).toBe("method_not_allowed");
    },
  );

  it("answers 401 before 405 when the request is not signed in", async () => {
    const response = await request("GET", "/session", {
      "Sec-Fetch-Site": "same-origin",
    });
    expect(response.status).toBe(401);
    expect(response.headers.get("Allow")).toBeNull();
  });
});
