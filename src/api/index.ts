import { type Context, Hono } from "hono";
import { csrf } from "hono/csrf";
import { HTTPException } from "hono/http-exception";
import {
  clearSessionCookie,
  endAllSessions,
  endSession,
  hasSessionCookie,
  readSession,
} from "../auth/sessions";
import type { AppEnv } from "../types";
import artifacts from "./artifacts";
import { ApiError, apiError } from "./errors";
import { methodNotAllowed, parseQuery } from "./requests";

const api = new Hono<AppEnv>();

// Defaults: Sec-Fetch-Site must be same-origin, or Origin must equal the
// request's origin. JSON bodies are left to the CORS preflight, which the API
// never answers with Access-Control-Allow-* headers.
const checkOrigin = csrf();

/** Whether Hono's csrf middleware lets the request through. */
async function passesOriginCheck(c: Context<AppEnv>): Promise<boolean> {
  try {
    await checkOrigin(c, async () => {});
    return true;
  } catch (err) {
    if (err instanceof HTTPException && err.status === 403) {
      return false;
    }
    throw err;
  }
}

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
  if (!(await passesOriginCheck(c))) {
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
  parseQuery(c, []);
  await endSession(c);
  return c.body(null, 204);
});

api.all("/session", methodNotAllowed(["DELETE"]));

api.delete("/sessions", async (c) => {
  parseQuery(c, []);
  await endAllSessions(c);
  return c.body(null, 204);
});
api.all("/sessions", methodNotAllowed(["DELETE"]));

api.route("/artifacts", artifacts);

// Registered last, after the authentication middleware, so a caller that is
// not signed in gets 401 whatever the path.
api.all("*", (c) =>
  apiError(c, 404, "not_found", "The path matches no endpoint."),
);

api.onError((err, c) => {
  if (err instanceof ApiError) {
    return apiError(c, err.status, err.code, err.message, err.field);
  }
  // The error goes to the Workers logs only, never into the response body.
  console.error(err);
  return apiError(c, 500, "internal_error", "The registry failed.");
});

export default api;
