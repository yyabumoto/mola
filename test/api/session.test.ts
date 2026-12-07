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
  it("クッキーがなければ 401 unauthenticated を返し、クッキーを消さない", async () => {
    const response = await signOut("/api/v1/session", {
      "Sec-Fetch-Site": "same-origin",
    });
    expect(response.status).toBe(401);
    expect(await errorCode(response)).toBe("unauthenticated");
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("全体の期限切れのクッキーなら 401 を返し、クッキーを消す", async () => {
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

  it("アイドル期限切れのクッキーなら 401 を返し、クッキーを消す", async () => {
    const now = Date.now();
    const { id } = await createSession({
      createdAt: now - 2 * HOUR,
      lastUsedAt: now - HOUR,
    });
    const response = await signOut("/api/v1/session", sameOrigin(id));
    expect(response.status).toBe(401);
    expect(response.headers.get("Set-Cookie")).toBe(CLEAR_COOKIE);
  });

  it("Authorization ヘッダーがあれば、有効なクッキーがあっても 401 を返し、行を残す", async () => {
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

  it("Sec-Fetch-Site: cross-site なら 403 cross_origin_request を返し、行を残す", async () => {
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

  it("Sec-Fetch-Site がなく Origin が別の Worker なら 403 を返し、行を残す", async () => {
    const { id, idHash } = await createSession();
    const response = await signOut("/api/v1/session", {
      Cookie: `__Host-session=${id}`,
      Origin: "https://other.example.workers.dev",
    });
    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe("cross_origin_request");
    expect(await sessionRow(idHash)).not.toBeNull();
  });

  it("同一オリジンのリクエストなら 204 を返し、行とクッキーを消す", async () => {
    const { id, idHash } = await createSession();
    const response = await signOut("/api/v1/session", sameOrigin(id));
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    expect(response.headers.get("Set-Cookie")).toBe(CLEAR_COOKIE);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await sessionRow(idHash)).toBeNull();
  });

  it("サインアウトした後に同じクッキーで送ると 401 を返す", async () => {
    const { id } = await createSession();
    expect((await signOut("/api/v1/session", sameOrigin(id))).status).toBe(204);
    expect((await signOut("/api/v1/session", sameOrigin(id))).status).toBe(401);
  });

  it("他のセッションの行を消さない", async () => {
    const current = await createSession();
    const other = await createSession();
    const response = await signOut("/api/v1/session", sameOrigin(current.id));
    expect(response.status).toBe(204);
    expect(await sessionRow(other.idHash)).not.toBeNull();
  });

  it.each([
    ["session", "接頭辞なし"],
    ["__Secure-session", "__Secure- 接頭辞"],
  ])("クッキー名が %s（%s）なら 401 を返す", async (name) => {
    const { id, idHash } = await createSession();
    const response = await signOut("/api/v1/session", {
      Cookie: `${name}=${id}`,
      "Sec-Fetch-Site": "same-origin",
    });
    expect(response.status).toBe(401);
    expect(await sessionRow(idHash)).not.toBeNull();
  });

  it("D1 が例外を投げると 500 internal_error を返し、クッキーを付けず、例外をログに出す", async () => {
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
  it("204 を返し、すべてのセッションの行とクッキーを消す", async () => {
    const current = await createSession();
    const other = await createSession();
    const response = await signOut("/api/v1/sessions", sameOrigin(current.id));
    expect(response.status).toBe(204);
    expect(response.headers.get("Set-Cookie")).toBe(CLEAR_COOKIE);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await sessionRow(current.idHash)).toBeNull();
    expect(await sessionRow(other.idHash)).toBeNull();
  });

  it("クッキーがなければ 401 を返し、行を残す", async () => {
    const { idHash } = await createSession();
    const response = await signOut("/api/v1/sessions", {
      "Sec-Fetch-Site": "same-origin",
    });
    expect(response.status).toBe(401);
    expect(await sessionRow(idHash)).not.toBeNull();
  });

  it("Sec-Fetch-Site: cross-site なら 403 を返し、行を残す", async () => {
    const { id, idHash } = await createSession();
    const response = await signOut("/api/v1/sessions", {
      Cookie: `__Host-session=${id}`,
      "Sec-Fetch-Site": "cross-site",
    });
    expect(response.status).toBe(403);
    expect(await sessionRow(idHash)).not.toBeNull();
  });
});

describe("サインアウトのクラス", () => {
  it.each(["/api/v1/session", "/api/v1/sessions"] as const)(
    "OIDC で始めたセッションでも %s が 204 を返す",
    async (path) => {
      const { id, idHash } = await createSession({ method: "oidc" });
      const response = await signOut(path, sameOrigin(id));
      expect(response.status).toBe(204);
      expect(await sessionRow(idHash)).toBeNull();
    },
  );
});
