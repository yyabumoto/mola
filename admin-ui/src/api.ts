import { redirect } from "react-router";
import type { ApiErrorCode as WorkerApiErrorCode } from "../../src/api/errors";
import { signInPath } from "./returnTarget";

// The codes of Errors in docs/spec/api.md, as a list so that the code of a
// response can be checked at run time.
export const apiErrorCodes = [
  "invalid_request",
  "unauthenticated",
  "cross_origin_request",
  "session_required",
  "passkey_required",
  "not_found",
  "method_not_allowed",
  "no_versions",
  "last_version",
  "file_exists",
  "upload_in_progress",
  "newer_version_exists",
  "length_required",
  "file_too_large",
  "version_too_large",
  "unsupported_media_type",
  "invalid_field",
  "invalid_path",
  "unsupported_file_type",
  "too_many_files",
  "missing_index_html",
  "internal_error",
] as const;

export type ApiErrorCode = (typeof apiErrorCodes)[number];

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;

// The Worker answers with the codes of src/api/errors.ts. Type checking fails
// when this list and the Worker's differ in either direction.
true satisfies Equal<ApiErrorCode, WorkerApiErrorCode>;

export class ApiError extends Error {
  readonly name = "ApiError";

  constructor(
    // 0 when there is no response.
    readonly status: number,
    readonly code: ApiErrorCode | "network_error",
    message: string,
    readonly field?: string,
  ) {
    super(message);
  }
}

export type ApiRequestInit = {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
} & (
  | { json?: unknown; body?: never }
  // A file upload.
  | { body?: BodyInit; json?: never }
);

const unexpectedAnswer = "The registry did not answer as expected.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isApiErrorCode(value: unknown): value is ApiErrorCode {
  return (apiErrorCodes as readonly unknown[]).includes(value);
}

async function errorOf(response: Response): Promise<ApiError> {
  const body: unknown = await response.json().catch(() => undefined);
  const error = isRecord(body) ? body.error : undefined;
  if (
    isRecord(error) &&
    isApiErrorCode(error.code) &&
    typeof error.message === "string"
  ) {
    return new ApiError(
      response.status,
      error.code,
      error.message,
      typeof error.field === "string" ? error.field : undefined,
    );
  }
  return new ApiError(response.status, "internal_error", unexpectedAnswer);
}

// Sends a request to /api/v1<path> for the loader or action of `request` and
// returns a successful response. Throws an ApiError for any other answer, and
// a redirect to Sign in for 401.
export async function apiRequest(
  request: Request,
  path: `/${string}`,
  init: ApiRequestInit = {},
): Promise<Response> {
  const headers: Record<string, string> = { Accept: "application/json" };
  let body = init.body;
  if (init.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(init.json);
  }

  let response: Response;
  try {
    response = await fetch(`/api/v1${path}`, {
      method: init.method ?? "GET",
      credentials: "same-origin",
      headers,
      body,
      signal: request.signal,
    });
  } catch (error) {
    // React Router discards the result of a cancelled navigation.
    if (request.signal.aborted) {
      throw error;
    }
    throw new ApiError(
      0,
      "network_error",
      "The registry could not be reached.",
    );
  }

  if (response.status === 401) {
    throw redirect(signInPath(request));
  }
  if (response.ok) {
    return response;
  }
  throw await errorOf(response);
}

// Like apiRequest, and returns the body as JSON, or undefined for 204.
export async function apiJson<T>(
  request: Request,
  path: `/${string}`,
  init?: ApiRequestInit,
): Promise<T> {
  const response = await apiRequest(request, path, init);
  if (response.status === 204) {
    return undefined as T;
  }
  try {
    return (await response.json()) as T;
  } catch {
    throw new ApiError(response.status, "internal_error", unexpectedAnswer);
  }
}
