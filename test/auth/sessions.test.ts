import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import {
  generateSessionId,
  hashSessionId,
  readSession,
  type SignInMethod,
  startSession,
} from "../../src/auth/sessions";
import type { AppEnv } from "../../src/types";
import { insertSessionRow, sessionRow } from "../helpers";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const app = new Hono<AppEnv>()
  .post("/start/:method", async (c) => {
    await startSession(c, c.req.param("method") as SignInMethod);
    return c.body(null, 204);
  })
  .get("/read", async (c) => c.json(await readSession(c)));

function cookieHeader(id: string): Record<string, string> {
  return { Cookie: `__Host-session=${id}` };
}

function sessionIdFrom(response: Response): string {
  const match = /^__Host-session=([^;]*);/.exec(
    response.headers.get("Set-Cookie") ?? "",
  );
  if (match === null) {
    throw new Error("No session cookie was set.");
  }
  return match[1];
}

async function start(
  method: SignInMethod,
  headers: Record<string, string> = {},
): Promise<Response> {
  return app.request(
    `https://mola.example.workers.dev/start/${method}`,
    { method: "POST", headers },
    env,
  );
}

async function read(headers: Record<string, string>): Promise<unknown> {
  const response = await app.request(
    "https://mola.example.workers.dev/read",
    { headers },
    env,
  );
  return response.json();
}

describe("generateSessionId", () => {
  it("base64url の 43 文字を返す", () => {
    expect(generateSessionId()).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("1,000 回呼んで重複しない", () => {
    const ids = new Set(Array.from({ length: 1000 }, generateSessionId));
    expect(ids.size).toBe(1000);
  });
});

describe("hashSessionId", () => {
  it("SHA-256 を 16 進の小文字で返す", async () => {
    expect(await hashSessionId("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});

describe("startSession", () => {
  it("__Host- の HttpOnly、Secure、SameSite=Strict のクッキーを付け、期限は付けない", async () => {
    const response = await start("passkey");
    expect(response.headers.get("Set-Cookie")).toMatch(
      /^__Host-session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; Secure; SameSite=Strict$/,
    );
  });

  it("ID そのものではなくハッシュだけを保存する", async () => {
    const id = sessionIdFrom(await start("passkey"));
    expect(await sessionRow(await hashSessionId(id))).not.toBeNull();
    const { results } = await env.DB.prepare("SELECT * FROM sessions").all();
    expect(JSON.stringify(results)).not.toContain(id);
  });

  it.each(["oidc", "passkey"] as const)(
    "method に %s を記録し、期限をサインインから 24 時間にする",
    async (method) => {
      const id = sessionIdFrom(await start(method));
      const row = await sessionRow(await hashSessionId(id));
      expect(row).toMatchObject({ method });
      expect(row?.expires_at).toBe((row?.created_at as number) + 24 * HOUR);
      expect(row?.last_used_at).toBe(row?.created_at);
    },
  );

  it("セッションのクッキーが付いていれば、その行を消して別の ID を発行する", async () => {
    const oldId = sessionIdFrom(await start("passkey"));
    const newId = sessionIdFrom(await start("passkey", cookieHeader(oldId)));
    expect(newId).not.toBe(oldId);
    expect(await sessionRow(await hashSessionId(oldId))).toBeNull();
    expect(await sessionRow(await hashSessionId(newId))).not.toBeNull();
  });

  it("クッキーが付いていなければ、既存の行を残して新しい行を足す", async () => {
    const oldId = sessionIdFrom(await start("passkey"));
    const newId = sessionIdFrom(await start("oidc"));
    expect(await sessionRow(await hashSessionId(oldId))).not.toBeNull();
    expect(await sessionRow(await hashSessionId(newId))).toMatchObject({
      method: "oidc",
    });
  });
});

describe("readSession", () => {
  it("有効なクッキーならセッションを返す", async () => {
    const id = generateSessionId();
    const now = Date.now();
    await insertSessionRow(await hashSessionId(id), {
      method: "oidc",
      createdAt: now - MINUTE,
      lastUsedAt: now - MINUTE,
      expiresAt: now + HOUR,
    });
    expect(await read(cookieHeader(id))).toEqual({
      method: "oidc",
      createdAt: now - MINUTE,
      lastUsedAt: now - MINUTE,
      expiresAt: now + HOUR,
    });
  });

  it("クッキーがなければ null を返す", async () => {
    expect(await read({})).toBeNull();
  });

  it.each([
    ["42 文字", "a".repeat(42)],
    ["44 文字", "a".repeat(44)],
    ["base64url 以外の文字を含む", `${"a".repeat(42)}+`],
  ])("値が %s なら null を返す", async (_, id) => {
    expect(await read(cookieHeader(id))).toBeNull();
  });

  it("行がなければ null を返す", async () => {
    expect(await read(cookieHeader(generateSessionId()))).toBeNull();
  });

  it("全体の期限を過ぎていれば null を返す", async () => {
    const id = generateSessionId();
    const now = Date.now();
    await insertSessionRow(await hashSessionId(id), {
      method: "passkey",
      createdAt: now - 24 * HOUR,
      lastUsedAt: now - MINUTE,
      expiresAt: now,
    });
    expect(await read(cookieHeader(id))).toBeNull();
  });

  it("アイドル期限を過ぎていれば null を返す", async () => {
    const id = generateSessionId();
    const now = Date.now();
    await insertSessionRow(await hashSessionId(id), {
      method: "passkey",
      createdAt: now - 2 * HOUR,
      lastUsedAt: now - HOUR,
      expiresAt: now + HOUR,
    });
    expect(await read(cookieHeader(id))).toBeNull();
  });

  it("最後の使用から 5 分未満なら last_used_at を更新しない", async () => {
    const id = generateSessionId();
    const idHash = await hashSessionId(id);
    const lastUsedAt = Date.now() - 5 * MINUTE + 10_000;
    await insertSessionRow(idHash, {
      method: "passkey",
      createdAt: lastUsedAt,
      lastUsedAt,
      expiresAt: lastUsedAt + HOUR,
    });
    expect(await read(cookieHeader(id))).toMatchObject({ lastUsedAt });
    expect(await sessionRow(idHash)).toMatchObject({
      last_used_at: lastUsedAt,
    });
  });

  it("最後の使用から 5 分以上なら last_used_at を更新する", async () => {
    const id = generateSessionId();
    const idHash = await hashSessionId(id);
    const lastUsedAt = Date.now() - 5 * MINUTE;
    await insertSessionRow(idHash, {
      method: "passkey",
      createdAt: lastUsedAt,
      lastUsedAt,
      expiresAt: lastUsedAt + HOUR,
    });
    const session = (await read(cookieHeader(id))) as { lastUsedAt: number };
    expect(session.lastUsedAt).toBeGreaterThanOrEqual(lastUsedAt + 5 * MINUTE);
    expect(await sessionRow(idHash)).toMatchObject({
      last_used_at: session.lastUsedAt,
    });
  });
});
