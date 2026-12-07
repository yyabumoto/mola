import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import {
  deleteAllSessions,
  deleteSession,
  findSession,
  insertSession,
  touchSession,
} from "../db/sessions";
import type { AppEnv } from "../types";

/** With the "host" prefix the cookie is named __Host-session. */
export const SESSION_COOKIE_NAME = "session";
export const OVERALL_TIMEOUT_MS = 24 * 60 * 60 * 1000;
export const IDLE_TIMEOUT_MS = 60 * 60 * 1000;
export const TOUCH_INTERVAL_MS = 5 * 60 * 1000;

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;

// Hono adds Secure and Path=/ and removes Domain for the "host" prefix. No
// Max-Age or Expires, so the browser does not keep the cookie across restarts.
const COOKIE_OPTIONS = {
  prefix: "host",
  httpOnly: true,
  sameSite: "Strict",
} as const;

export type SignInMethod = "oidc" | "passkey";

export interface Session {
  /** How the administrator signed in to start this session. */
  method: SignInMethod;
  /** Unix milliseconds when the administrator signed in. */
  createdAt: number;
  /** Unix milliseconds when the session was last recorded as used. */
  lastUsedAt: number;
  /** Unix milliseconds when the session ends whatever its use. */
  expiresAt: number;
}

/** 32 random bytes as unpadded base64url (43 characters). */
export function generateSessionId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

/** SHA-256 of the ID as 64 lowercase hexadecimal characters. */
export async function hashSessionId(id: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(id),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

function sessionIdFromCookie(c: Context<AppEnv>): string | null {
  const id = getCookie(c, SESSION_COOKIE_NAME, "host");
  return id !== undefined && SESSION_ID_PATTERN.test(id) ? id : null;
}

/**
 * Starts a new session after a successful sign-in and sets its cookie. If the
 * request carries a session cookie, that session is ended.
 *
 * The OIDC callback is a cross-site navigation from the IdP, so the
 * SameSite=Strict cookie is not sent and the old row stays until it expires.
 * The browser's cookie is still replaced by the new one.
 */
export async function startSession(
  c: Context<AppEnv>,
  method: SignInMethod,
): Promise<void> {
  const db = c.env.DB;
  const oldId = sessionIdFromCookie(c);
  if (oldId !== null) {
    await deleteSession(db, await hashSessionId(oldId));
  }
  const id = generateSessionId();
  const now = Date.now();
  await insertSession(
    db,
    await hashSessionId(id),
    method,
    now,
    now + OVERALL_TIMEOUT_MS,
    IDLE_TIMEOUT_MS,
  );
  setCookie(c, SESSION_COOKIE_NAME, id, COOKIE_OPTIONS);
}

/**
 * Returns the session of the request's cookie, or null if there is none or it
 * is not valid. Records the use at most once per TOUCH_INTERVAL_MS. Does not
 * check the origin of the request.
 */
export async function readSession(c: Context<AppEnv>): Promise<Session | null> {
  const id = sessionIdFromCookie(c);
  if (id === null) {
    return null;
  }
  const db = c.env.DB;
  const idHash = await hashSessionId(id);
  const now = Date.now();
  const session = await findSession(db, idHash, now, IDLE_TIMEOUT_MS);
  if (session === null) {
    return null;
  }
  if (now - session.lastUsedAt >= TOUCH_INTERVAL_MS) {
    await touchSession(db, idHash, now);
    return { ...session, lastUsedAt: now };
  }
  return session;
}

/** Whether the request carries a session cookie, valid or not. */
export function hasSessionCookie(c: Context<AppEnv>): boolean {
  return getCookie(c, SESSION_COOKIE_NAME, "host") !== undefined;
}

/** Ends the session of the request's cookie and deletes the cookie. */
export async function endSession(c: Context<AppEnv>): Promise<void> {
  const id = sessionIdFromCookie(c);
  if (id !== null) {
    await deleteSession(c.env.DB, await hashSessionId(id));
  }
  clearSessionCookie(c);
}

/** Ends every session and deletes the request's cookie. */
export async function endAllSessions(c: Context<AppEnv>): Promise<void> {
  await deleteAllSessions(c.env.DB);
  clearSessionCookie(c);
}

/** Adds a Set-Cookie that deletes the session cookie. */
export function clearSessionCookie(c: Context<AppEnv>): void {
  deleteCookie(c, SESSION_COOKIE_NAME, COOKIE_OPTIONS);
}
