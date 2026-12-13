import { exports } from "cloudflare:workers";
import { generateSessionId, hashSessionId } from "../../src/auth/sessions";
import { insertSessionRow } from "../helpers";

export const ORIGIN = "https://mola.example.workers.dev";

/** Creates a valid session, by default a passkey one, and returns its cookie value. */
export async function createSessionCookie(
  method: "oidc" | "passkey" = "passkey",
): Promise<string> {
  const id = generateSessionId();
  const createdAt = Date.now() - 60 * 1000;
  await insertSessionRow(await hashSessionId(id), {
    method,
    createdAt,
    lastUsedAt: createdAt,
    expiresAt: createdAt + 24 * 60 * 60 * 1000,
  });
  return id;
}

/** Headers of a signed-in request from the registry's own origin. */
export function sameOrigin(sessionId: string): Record<string, string> {
  return {
    Cookie: `__Host-session=${sessionId}`,
    "Sec-Fetch-Site": "same-origin",
  };
}

/** Sends a request to /api/v1<path> through the Worker. */
export function request(
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: string,
): Promise<Response> {
  return exports.default.fetch(`${ORIGIN}/api/v1${path}`, {
    method,
    headers,
    body,
  });
}

export interface ErrorBody {
  error: { code: string; message: string; field?: string };
}

export async function errorBody(response: Response): Promise<ErrorBody> {
  return (await response.json()) as ErrorBody;
}
