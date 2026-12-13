import type { Context } from "hono";

export type ApiErrorStatus =
  | 400
  | 401
  | 403
  | 404
  | 405
  | 409
  | 411
  | 413
  | 415
  | 422
  | 500;

export type ApiErrorCode =
  | "invalid_request"
  | "unauthenticated"
  | "cross_origin_request"
  | "session_required"
  | "passkey_required"
  | "not_found"
  | "method_not_allowed"
  | "artifact_trashed"
  | "no_versions"
  | "file_exists"
  | "upload_in_progress"
  | "newer_version_exists"
  | "length_required"
  | "file_too_large"
  | "version_too_large"
  | "too_many_files"
  | "unsupported_media_type"
  | "invalid_field"
  | "invalid_path"
  | "unsupported_file_type"
  | "missing_index_html"
  | "internal_error";

/**
 * Returns an error response in the API's error format. Sets
 * Cache-Control: no-store itself, so responses from onError have it too.
 */
export function apiError(
  c: Context,
  status: ApiErrorStatus,
  code: ApiErrorCode,
  message: string,
  field?: string,
): Response {
  c.header("Cache-Control", "no-store");
  const error =
    field === undefined ? { code, message } : { code, message, field };
  return c.json({ error }, status);
}

/**
 * An error to answer the request with. Thrown by handlers and request checks,
 * and turned into a response by the API's onError without being logged.
 */
export class ApiError extends Error {
  constructor(
    readonly status: ApiErrorStatus,
    readonly code: ApiErrorCode,
    message: string,
    readonly field?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}
