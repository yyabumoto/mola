import type { Handler } from "hono";
import { apiError } from "./errors";

/**
 * Returns a handler that answers 405 method_not_allowed with an Allow header.
 * Register it with all() after the path's other handlers.
 */
export function methodNotAllowed(allow: readonly string[]): Handler {
  const header = allow.join(", ");
  return (c) => {
    c.header("Allow", header);
    return apiError(
      c,
      405,
      "method_not_allowed",
      `The path does not accept ${c.req.method}.`,
    );
  };
}
