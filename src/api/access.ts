import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "../types";
import { ApiError } from "./errors";

/**
 * The Passkey only access class (api.md "Callers"). Put it on a route before
 * the handler, so it runs after authentication and the origin check and
 * before the path, query and body are read.
 */
export const passkeyOnly: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.get("session").method !== "passkey") {
    throw new ApiError(
      403,
      "passkey_required",
      "Sign in with a passkey to continue.",
    );
  }
  await next();
};
