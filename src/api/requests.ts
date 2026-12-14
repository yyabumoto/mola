import type { Context, Handler } from "hono";
import { isArtifactId } from "../artifact-ids";
import type { ArtifactPosition } from "../db/artifacts";
import { MAX_FILE_BYTES } from "../limits";
import { contentTypeFor, isValidFilePath } from "../storage/files";
import { ApiError, apiError } from "./errors";

/**
 * Reads a JSON object from the request body. Answers 415 unless Content-Type
 * is application/json (parameters allowed, case-insensitive), and 400 when
 * the body is not JSON or not an object (arrays and null included).
 */
export async function readJsonObject(
  c: Context,
): Promise<Record<string, unknown>> {
  const contentType = c.req.header("Content-Type");
  const mediaType = contentType?.split(";", 1)[0].trim().toLowerCase();
  if (mediaType !== "application/json") {
    throw new ApiError(
      415,
      "unsupported_media_type",
      "The body must be sent with Content-Type: application/json.",
    );
  }
  const text = await c.req.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new ApiError(400, "invalid_request", "The body is not valid JSON.");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ApiError(
      400,
      "invalid_request",
      "The body is not a JSON object.",
    );
  }
  return body as Record<string, unknown>;
}

/** Answers 400 invalid_request, naming the member, when a member is not in allowed. */
export function rejectUnknownMembers(
  body: Record<string, unknown>,
  allowed: readonly string[],
): void {
  for (const name of Object.keys(body)) {
    if (!allowed.includes(name)) {
      throw new ApiError(
        400,
        "invalid_request",
        `The member ${JSON.stringify(name)} is not defined for this request.`,
        name,
      );
    }
  }
}

export type TextField = "title" | "description" | "note";

const TEXT_FIELD_LIMITS: Record<TextField, number> = {
  title: 200,
  description: 2000,
  note: 1000,
};

// U+0000 to U+001F and U+007F to U+009F. Descriptions and notes may also
// contain tabs and line feeds.
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this rejects.
const TITLE_CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this rejects.
const MULTILINE_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u;

/**
 * Checks a text field and returns the value to store: trimmed, and null for
 * an empty description or note. Answers 400 for a value of the wrong type and
 * 422 invalid_field for a value that breaks the text field rules.
 */
export function parseTextField(field: "title", value: unknown): string;
export function parseTextField(
  field: "description" | "note",
  value: unknown,
): string | null;
export function parseTextField(
  field: TextField,
  value: unknown,
): string | null {
  if (value === null && field !== "title") {
    return null;
  }
  if (typeof value !== "string") {
    throw new ApiError(
      400,
      "invalid_request",
      field === "title"
        ? "The title must be a string."
        : `The ${field} must be a string or null.`,
      field,
    );
  }
  // D1 would store an unpaired surrogate as U+FFFD, changing the value.
  if (!value.isWellFormed()) {
    throw invalidField(field, `The ${field} is not valid Unicode.`);
  }
  const trimmed = value.trim();
  const control = field === "title" ? TITLE_CONTROL : MULTILINE_CONTROL;
  if (control.test(trimmed)) {
    throw invalidField(field, `The ${field} contains a control character.`);
  }
  const limit = TEXT_FIELD_LIMITS[field];
  if ([...trimmed].length > limit) {
    throw invalidField(
      field,
      `The ${field} is longer than ${limit} characters.`,
    );
  }
  if (trimmed === "") {
    if (field === "title") {
      throw invalidField(field, "The title is empty.");
    }
    return null;
  }
  return trimmed;
}

function invalidField(field: TextField, message: string): ApiError {
  return new ApiError(422, "invalid_field", message, field);
}

function notFound(): ApiError {
  return new ApiError(404, "not_found", "The artifact does not exist.");
}

/** The :id path parameter. Answers 404 when it is not in the artifact ID format. */
export function artifactIdParam(c: Context): string {
  const id = c.req.param("id");
  if (id === undefined || !isArtifactId(id)) {
    throw notFound();
  }
  return id;
}

const VERSION_NUMBER_PATTERN = /^[1-9][0-9]*$/;

/**
 * A version number path parameter. Answers 404 for any form other than a
 * positive decimal integer without leading zeros that is a safe integer.
 */
export function versionNumberParam(c: Context, name: string): number {
  const value = c.req.param(name);
  if (value === undefined || !VERSION_NUMBER_PATTERN.test(value)) {
    throw new ApiError(404, "not_found", "The version does not exist.");
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number)) {
    throw new ApiError(404, "not_found", "The version does not exist.");
  }
  return number;
}

/**
 * Parses the query string of the request URL. Hono and URLSearchParams accept
 * values that are not valid UTF-8, so the raw query is decoded here and such
 * values are answered with 400. Names not in allowed, and names given more
 * than once, are answered with 400 as well.
 */
export function parseQuery(
  c: Context,
  allowed: readonly string[],
): Map<string, string> {
  const url = c.req.url;
  const start = url.indexOf("?");
  const query = start === -1 ? "" : url.slice(start + 1);
  const params = new Map<string, string>();
  for (const part of query.split("&")) {
    if (part === "") {
      continue;
    }
    const equals = part.indexOf("=");
    const rawName = equals === -1 ? part : part.slice(0, equals);
    const rawValue = equals === -1 ? "" : part.slice(equals + 1);
    const name = decodeQueryComponent(rawName);
    if (name === null) {
      throw new ApiError(
        400,
        "invalid_request",
        "A query parameter name is not valid UTF-8.",
      );
    }
    if (!allowed.includes(name)) {
      throw new ApiError(
        400,
        "invalid_request",
        `The query parameter ${JSON.stringify(name)} is not defined for this request.`,
        name,
      );
    }
    if (params.has(name)) {
      throw new ApiError(
        400,
        "invalid_request",
        `The query parameter ${JSON.stringify(name)} is given more than once.`,
        name,
      );
    }
    const value = decodeQueryComponent(rawValue);
    if (value === null) {
      throw new ApiError(
        400,
        "invalid_request",
        `The query parameter ${JSON.stringify(name)} is not valid UTF-8.`,
        name,
      );
    }
    params.set(name, value);
  }
  return params;
}

/** Percent-decodes as UTF-8 with + read as a space; null when that fails. */
function decodeQueryComponent(raw: string): string | null {
  try {
    return decodeURIComponent(raw.replaceAll("+", " "));
  } catch {
    return null;
  }
}

/** The path query parameter, decoded. Answers 400 invalid_request (field "path") when it is missing. */
export function pathQueryParam(query: Map<string, string>): string {
  const path = query.get("path");
  if (path === undefined) {
    throw new ApiError(
      400,
      "invalid_request",
      "The path query parameter is required.",
      "path",
    );
  }
  return path;
}

/**
 * The path query parameter of a file upload. Answers 400 when it is missing,
 * 422 invalid_path when it breaks the file path rules and 422
 * unsupported_file_type when its extension is not allowed.
 */
export function parseFilePath(query: Map<string, string>): string {
  const path = pathQueryParam(query);
  if (!isValidFilePath(path)) {
    throw new ApiError(
      422,
      "invalid_path",
      "The path breaks the file path rules.",
    );
  }
  if (contentTypeFor(path) === null) {
    throw new ApiError(
      422,
      "unsupported_file_type",
      "The file type of the path is not allowed.",
    );
  }
  return path;
}

/**
 * The path query parameter of a file download. Answers 400 when it is
 * missing, and 404 not_found when it breaks the file path rules or its type
 * is not allowed, as for a file that does not exist.
 */
export function downloadFilePath(query: Map<string, string>): string {
  const path = pathQueryParam(query);
  // The same checks as getFile, made here so that such a path is answered
  // before the database is read.
  if (!isValidFilePath(path) || contentTypeFor(path) === null) {
    throw new ApiError(
      404,
      "not_found",
      "The artifact, version or file does not exist.",
    );
  }
  return path;
}

const CONTENT_LENGTH_PATTERN = /^(0|[1-9][0-9]*)$/;

/**
 * The Content-Length of the request in bytes. Answers 411 when it is absent,
 * as for a streamed body, and 400 when it is not a decimal number of bytes.
 */
export function parseContentLength(c: Context): number {
  const value = c.req.header("Content-Length");
  if (value === undefined) {
    throw new ApiError(
      411,
      "length_required",
      "The upload must be sent with Content-Length.",
    );
  }
  const length = Number(value);
  if (!CONTENT_LENGTH_PATTERN.test(value) || !Number.isSafeInteger(length)) {
    throw new ApiError(
      400,
      "invalid_request",
      "Content-Length must be a decimal number of bytes.",
    );
  }
  return length;
}

/** Answers 413 file_too_large when size is larger than the limit per file. */
export function checkFileSize(size: number): void {
  if (size > MAX_FILE_BYTES) {
    throw new ApiError(
      413,
      "file_too_large",
      `The file is larger than ${MAX_FILE_BYTES.toLocaleString("en-US")} bytes.`,
    );
  }
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const LIMIT_PATTERN = /^[1-9][0-9]*$/;

/** The limit and cursor query parameters of a list of artifacts. */
export function parsePagination(query: Map<string, string>): {
  limit: number;
  after: ArtifactPosition | null;
} {
  const rawLimit = query.get("limit");
  let limit = DEFAULT_LIMIT;
  if (rawLimit !== undefined) {
    limit = LIMIT_PATTERN.test(rawLimit) ? Number(rawLimit) : 0;
    if (limit < 1 || limit > MAX_LIMIT) {
      throw new ApiError(
        400,
        "invalid_request",
        `limit must be an integer from 1 to ${MAX_LIMIT}.`,
        "limit",
      );
    }
  }
  const rawCursor = query.get("cursor");
  const after = rawCursor === undefined ? null : decodeCursor(rawCursor);
  return { limit, after };
}

// A cursor is "a.<time>.<id>" in base64url without padding. The "a." prefix
// is kept so that cursors already issued stay valid.
const CURSOR_PATTERN = /^a\.(0|[1-9][0-9]{0,15})\.([0-9a-hjkmnp-tv-z]{20})$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

export function encodeCursor(position: ArtifactPosition): string {
  const text = `a.${position.time}.${position.id}`;
  return btoa(text)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function decodeCursor(cursor: string): ArtifactPosition {
  const invalid = new ApiError(
    400,
    "invalid_request",
    "The cursor is not valid for this request.",
    "cursor",
  );
  if (!BASE64URL_PATTERN.test(cursor)) {
    throw invalid;
  }
  let text: string;
  try {
    text = atob(cursor.replaceAll("-", "+").replaceAll("_", "/"));
  } catch {
    throw invalid;
  }
  const match = CURSOR_PATTERN.exec(text);
  if (match === null) {
    throw invalid;
  }
  const time = Number(match[1]);
  if (!Number.isSafeInteger(time)) {
    throw invalid;
  }
  return { time, id: match[2] };
}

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
