import { Hono } from "hono";
import { isSameOriginRequest } from "../auth/request-origin";
import {
  clearSessionCookie,
  endAllSessions,
  endSession,
  hasSessionCookie,
  readSession,
} from "../auth/sessions";
import type { AppEnv } from "../types";
import { apiError } from "./errors";

const api = new Hono<AppEnv>();

api.use("*", async (c, next) => {
  c.header("Cache-Control", "no-store");

  // API tokens are not accepted yet, and a token request ignores cookies.
  if (c.req.header("Authorization") !== undefined) {
    return apiError(c, 401, "unauthenticated", "Sign in to continue.");
  }

  const session = await readSession(c);
  if (session === null) {
    if (hasSessionCookie(c)) {
      clearSessionCookie(c);
    }
    return apiError(c, 401, "unauthenticated", "Sign in to continue.");
  }

  // The session is kept, so a page that makes the browser send a cross-origin
  // request cannot sign the administrator out.
  if (!isSameOriginRequest(c.req.raw)) {
    return apiError(
      c,
      403,
      "cross_origin_request",
      "The request did not come from the registry's own origin.",
    );
  }

  c.set("session", session);
  await next();
});

api.delete("/session", async (c) => {
  await endSession(c);
  return c.body(null, 204);
});

api.delete("/sessions", async (c) => {
  await endAllSessions(c);
  return c.body(null, 204);
});

api.onError((err, c) => {
  // The error goes to the Workers logs only, never into the response body.
  console.error(err);
  return apiError(c, 500, "internal_error", "The registry failed.");
});

export default api;
