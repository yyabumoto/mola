import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { generateSessionId, hashSessionId } from "../../src/auth/sessions";
import app from "../../src/index";
import { insertSessionRow, sessionRow } from "../helpers";

const ORIGIN = "https://mola.example.workers.dev";
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const CLEAR_COOKIE =
  "__Host-session=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict";

interface TestSession {
  id: string;
  idHash: string;
}

async function createSession({
  method = "passkey",
  createdAt = Date.now() - MINUTE,
  lastUsedAt = createdAt,
  expiresAt = createdAt + 24 * HOUR,
}: {
  method?: "oidc" | "passkey";
  createdAt?: number;
  lastUsedAt?: number;
  expiresAt?: number;
} = {}): Promise<TestSession> {
  const id = generateSessionId();
  const idHash = await hashSessionId(id);
  await insertSessionRow(idHash, { method, createdAt, lastUsedAt, expiresAt });
  return { id, idHash };
}

function signOut(
  path: "/api/v1/session" | "/api/v1/sessions",
  headers: Record<string, string>,
): Promise<Response> {
  return exports.default.fetch(`${ORIGIN}${path}`, {
    method: "DELETE",
    headers,
  });
}

function sameOrigin(id: string): Record<string, string> {
  return { Cookie: `__Host-session=${id}`, "Sec-Fetch-Site": "same-origin" };
}

async function errorCode(response: Response): Promise<string> {
  const body = (await response.json()) as { error: { code: string } };
  return body.error.code;
}

describe("DELETE /api/v1/session", () => {
  it("returns 401 unauthenticated without a cookie and does not clear the cookie", async () => {
    const response = await signOut("/api/v1/session", {
      "Sec-Fetch-Site": "same-origin",
    });
    expect(response.status).toBe(401);
    expect(await errorCode(response)).toBe("unauthenticated");
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("returns 401 and clears the cookie when the session is past its overall timeout", async () => {
    const now = Date.now();
    const { id } = await createSession({
      createdAt: now - 24 * HOUR,
      lastUsedAt: now - MINUTE,
      expiresAt: now,
    });
    const response = await signOut("/api/v1/session", sameOrigin(id));
    expect(response.status).toBe(401);
    expect(await errorCode(response)).toBe("unauthenticated");
    expect(response.headers.get("Set-Cookie")).toBe(CLEAR_COOKIE);
  });

  it("returns 401 and clears the cookie when the session is past its idle timeout", async () => {
    const now = Date.now();
    const { id } = await createSession({
      createdAt: now - 2 * HOUR,
      lastUsedAt: now - HOUR,
    });
    const response = await signOut("/api/v1/session", sameOrigin(id));
    expect(response.status).toBe(401);
    expect(response.headers.get("Set-Cookie")).toBe(CLEAR_COOKIE);
  });

  it("returns 401 and keeps the row when an Authorization header is present, even with a valid cookie", async () => {
    const { id, idHash } = await createSession();
    const response = await signOut("/api/v1/session", {
      ...sameOrigin(id),
      Authorization: "Bearer x",
    });
    expect(response.status).toBe(401);
    expect(await errorCode(response)).toBe("unauthenticated");
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(await sessionRow(idHash)).not.toBeNull();
  });

  it("returns 403 cross_origin_request and keeps the row for Sec-Fetch-Site: cross-site", async () => {
    const { id, idHash } = await createSession();
    const response = await signOut("/api/v1/session", {
      Cookie: `__Host-session=${id}`,
      "Sec-Fetch-Site": "cross-site",
    });
    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe("cross_origin_request");
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await sessionRow(idHash)).not.toBeNull();
  });

  it("returns 403 and keeps the row without Sec-Fetch-Site when Origin is another Worker", async () => {
    const { id, idHash } = await createSession();
    const response = await signOut("/api/v1/session", {
      Cookie: `__Host-session=${id}`,
      Origin: "https://other.example.workers.dev",
    });
    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe("cross_origin_request");
    expect(await sessionRow(idHash)).not.toBeNull();
  });

  it("returns 403 and keeps the row for Sec-Fetch-Site: same-site", async () => {
    const { id, idHash } = await createSession();
    const response = await signOut("/api/v1/session", {
      Cookie: `__Host-session=${id}`,
      "Sec-Fetch-Site": "same-site",
    });
    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe("cross_origin_request");
    expect(await sessionRow(idHash)).not.toBeNull();
  });

  it("returns 403 and keeps the row with neither Sec-Fetch-Site nor Origin", async () => {
    const { id, idHash } = await createSession();
    const response = await signOut("/api/v1/session", {
      Cookie: `__Host-session=${id}`,
    });
    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe("cross_origin_request");
    expect(await sessionRow(idHash)).not.toBeNull();
  });

  it("returns 204 without Sec-Fetch-Site when Origin is the registry's origin", async () => {
    const { id, idHash } = await createSession();
    const response = await signOut("/api/v1/session", {
      Cookie: `__Host-session=${id}`,
      Origin: ORIGIN,
    });
    expect(response.status).toBe(204);
    expect(await sessionRow(idHash)).toBeNull();
  });

  it("returns 204 and deletes the row and the cookie for a same-origin request", async () => {
    const { id, idHash } = await createSession();
    const response = await signOut("/api/v1/session", sameOrigin(id));
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    expect(response.headers.get("Set-Cookie")).toBe(CLEAR_COOKIE);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await sessionRow(idHash)).toBeNull();
  });

  it("returns 401 for the same cookie after signing out", async () => {
    const { id } = await createSession();
    expect((await signOut("/api/v1/session", sameOrigin(id))).status).toBe(204);
    expect((await signOut("/api/v1/session", sameOrigin(id))).status).toBe(401);
  });

  it("keeps the rows of other sessions", async () => {
    const current = await createSession();
    const other = await createSession();
    const response = await signOut("/api/v1/session", sameOrigin(current.id));
    expect(response.status).toBe(204);
    expect(await sessionRow(other.idHash)).not.toBeNull();
  });

  it.each([
    ["session", "without a prefix"],
    ["__Secure-session", "with the __Secure- prefix"],
  ])("returns 401 for the cookie name %s (%s)", async (name) => {
    const { id, idHash } = await createSession();
    const response = await signOut("/api/v1/session", {
      Cookie: `${name}=${id}`,
      "Sec-Fetch-Site": "same-origin",
    });
    expect(response.status).toBe(401);
    expect(await sessionRow(idHash)).not.toBeNull();
  });

  it("returns 500 internal_error without a cookie and logs the error when D1 throws", async () => {
    const { id } = await createSession();
    const error = new Error("D1 is unavailable.");
    const throwingDb = {
      prepare() {
        throw error;
      },
    } as unknown as D1Database;
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    try {
      const response = await app.request(
        `${ORIGIN}/api/v1/session`,
        { method: "DELETE", headers: sameOrigin(id) },
        { ...env, DB: throwingDb },
      );
      expect(response.status).toBe(500);
      expect(await errorCode(response)).toBe("internal_error");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("Set-Cookie")).toBeNull();
      expect(consoleError).toHaveBeenCalledWith(error);
    } finally {
      consoleError.mockRestore();
    }
  });
});

describe("DELETE /api/v1/sessions", () => {
  it("returns 204 and deletes every session row and the cookie", async () => {
    const current = await createSession();
    const other = await createSession();
    const response = await signOut("/api/v1/sessions", sameOrigin(current.id));
    expect(response.status).toBe(204);
    expect(response.headers.get("Set-Cookie")).toBe(CLEAR_COOKIE);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await sessionRow(current.idHash)).toBeNull();
    expect(await sessionRow(other.idHash)).toBeNull();
  });

  it("returns 401 and keeps the rows without a cookie", async () => {
    const { idHash } = await createSession();
    const response = await signOut("/api/v1/sessions", {
      "Sec-Fetch-Site": "same-origin",
    });
    expect(response.status).toBe(401);
    expect(await sessionRow(idHash)).not.toBeNull();
  });

  it("returns 403 and keeps the rows for Sec-Fetch-Site: cross-site", async () => {
    const { id, idHash } = await createSession();
    const response = await signOut("/api/v1/sessions", {
      Cookie: `__Host-session=${id}`,
      "Sec-Fetch-Site": "cross-site",
    });
    expect(response.status).toBe(403);
    expect(await sessionRow(idHash)).not.toBeNull();
  });
});

// The origin check leaves JSON requests to the CORS preflight, so the API
// must never allow a cross-origin request.
describe("CORS", () => {
  it("answers a preflight without Access-Control-Allow-* headers", async () => {
    const response = await exports.default.fetch(`${ORIGIN}/api/v1/session`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://other.example.workers.dev",
        "Access-Control-Request-Method": "DELETE",
        "Access-Control-Request-Headers": "content-type",
      },
    });
    const allowHeaders = [...response.headers.keys()].filter((name) =>
      name.startsWith("access-control-allow-"),
    );
    expect(allowHeaders).toEqual([]);
  });

  it("answers a same-origin request without Access-Control-Allow-* headers", async () => {
    const { id } = await createSession();
    const response = await signOut("/api/v1/session", sameOrigin(id));
    expect(response.status).toBe(204);
    const allowHeaders = [...response.headers.keys()].filter((name) =>
      name.startsWith("access-control-allow-"),
    );
    expect(allowHeaders).toEqual([]);
  });
});

describe("sign-out access class", () => {
  it.each(["/api/v1/session", "/api/v1/sessions"] as const)(
    "%s returns 204 for a session started with OIDC",
    async (path) => {
      const { id, idHash } = await createSession({ method: "oidc" });
      const response = await signOut(path, sameOrigin(id));
      expect(response.status).toBe(204);
      expect(await sessionRow(idHash)).toBeNull();
    },
  );
});
