import type { Context } from "hono";

/**
 * Returns an error response in the API's error format. Sets
 * Cache-Control: no-store itself, so responses from onError have it too.
 */
export function apiError(
  c: Context,
  status: 401 | 403 | 500,
  code:
    | "unauthenticated"
    | "cross_origin_request"
    | "session_required"
    | "internal_error",
  message: string,
): Response {
  c.header("Cache-Control", "no-store");
  return c.json({ error: { code, message } }, status);
}
