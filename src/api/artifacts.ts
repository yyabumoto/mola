import { Hono } from "hono";
import {
  createArtifact,
  DEFAULT_TITLE,
  getArtifactWithVersions,
  listArtifacts,
  setVisibility,
  updateArtifact,
  type Visibility,
} from "../db/artifacts";
import { listPendingFiles } from "../db/pending-version-files";
import { updateVersionNote } from "../db/versions";
import { MAX_VERSION_BYTES, MAX_VERSION_FILES } from "../limits";
import { deleteArtifact, deleteVersion } from "../services/deletion";
import {
  getRegisteredVersionFile,
  listRegisteredVersionFiles,
  registerPendingVersion,
  startVersion,
  uploadVersionFile,
} from "../services/versions";
import type { AppEnv } from "../types";
import { passkeyOnly } from "./access";
import { ApiError } from "./errors";
import {
  artifactIdParam,
  checkFileSize,
  downloadFilePath,
  encodeCursor,
  methodNotAllowed,
  parseContentLength,
  parseFilePath,
  parsePagination,
  parseQuery,
  parseTextField,
  readJsonObject,
  rejectUnknownMembers,
  versionNumberParam,
} from "./requests";
import { apiTime, artifactResource, versionResource } from "./resources";

const artifacts = new Hono<AppEnv>();

const METADATA_MEMBERS = ["title", "description"] as const;

artifacts.get("/", async (c) => {
  const query = parseQuery(c, ["limit", "cursor"]);
  const { limit, after } = parsePagination(query);
  const page = await listArtifacts(c.env.DB, { limit, after });
  return c.json({
    artifacts: page.artifacts.map(artifactResource),
    nextCursor: page.next === null ? null : encodeCursor(page.next),
  });
});

artifacts.post("/", async (c) => {
  parseQuery(c, []);
  const body = await readJsonObject(c);
  rejectUnknownMembers(body, METADATA_MEMBERS);
  const title = Object.hasOwn(body, "title")
    ? parseTextField("title", body.title)
    : DEFAULT_TITLE;
  const description = Object.hasOwn(body, "description")
    ? parseTextField("description", body.description)
    : null;
  const artifact = await createArtifact(
    c.env.DB,
    { title, description },
    Date.now(),
  );
  c.header("Location", `/api/v1/artifacts/${artifact.id}`);
  return c.json(artifactResource(artifact), 201);
});

artifacts.all("/", methodNotAllowed(["GET", "HEAD", "POST"]));

artifacts.get("/:id", async (c) => {
  const id = artifactIdParam(c);
  parseQuery(c, []);
  const found = await getArtifactWithVersions(c.env.DB, id);
  if (found === null) {
    throw new ApiError(404, "not_found", "The artifact does not exist.");
  }
  return c.json({
    ...artifactResource(found.artifact),
    versions: found.versions.map(versionResource),
  });
});

artifacts.patch("/:id", async (c) => {
  const id = artifactIdParam(c);
  parseQuery(c, []);
  const body = await readJsonObject(c);
  rejectUnknownMembers(body, METADATA_MEMBERS);
  const changes: { title?: string; description?: string | null } = {};
  if (Object.hasOwn(body, "title")) {
    changes.title = parseTextField("title", body.title);
  }
  if (Object.hasOwn(body, "description")) {
    changes.description = parseTextField("description", body.description);
  }
  if (Object.keys(changes).length === 0) {
    throw new ApiError(
      400,
      "invalid_request",
      "The body must have title, description or both.",
    );
  }
  const result = await updateArtifact(c.env.DB, id, changes, Date.now());
  if (!result.ok) {
    throw new ApiError(404, "not_found", "The artifact does not exist.");
  }
  return c.json(artifactResource(result.artifact));
});

artifacts.delete("/:id", passkeyOnly, async (c) => {
  const id = artifactIdParam(c);
  parseQuery(c, []);
  // The endpoint has no body, so neither the body nor Content-Type is read.
  const result = await deleteArtifact(c.env.DB, c.env.BUCKET, id);
  if (!result.ok) {
    throw refusal(result.reason);
  }
  return c.body(null, 204);
});

artifacts.all("/:id", methodNotAllowed(["GET", "HEAD", "PATCH", "DELETE"]));

type Refusal =
  | "not-found"
  | "length-mismatch"
  | "file-exists"
  | "too-many-files"
  | "version-too-large"
  | "upload-in-progress"
  | "missing-index-html"
  | "newer-version-exists"
  | "no-versions"
  | "last-version";

/** The error for a reason returned by src/db or src/services. */
function refusal(reason: Refusal): ApiError {
  switch (reason) {
    case "not-found":
      return new ApiError(
        404,
        "not_found",
        "The artifact or version does not exist.",
      );
    case "length-mismatch":
      return new ApiError(
        400,
        "invalid_request",
        "The body is not as long as Content-Length.",
      );
    case "file-exists":
      return new ApiError(
        409,
        "file_exists",
        "The path is already reserved or stored with another size.",
      );
    case "too-many-files":
      return new ApiError(
        422,
        "too_many_files",
        `The version already has ${MAX_VERSION_FILES} files.`,
      );
    case "version-too-large":
      return new ApiError(
        413,
        "version_too_large",
        `The files of the version would be larger than ${MAX_VERSION_BYTES.toLocaleString("en-US")} bytes together.`,
      );
    case "upload-in-progress":
      return new ApiError(
        409,
        "upload_in_progress",
        "A path of the version is reserved but not stored, or was reserved during registration.",
      );
    case "missing-index-html":
      return new ApiError(
        422,
        "missing_index_html",
        "The version has no index.html at the top of the bundle.",
      );
    case "newer-version-exists":
      return new ApiError(
        409,
        "newer_version_exists",
        "A version with a higher number is registered.",
      );
    case "no-versions":
      return new ApiError(
        409,
        "no_versions",
        "The artifact has no registered version.",
      );
    case "last-version":
      return new ApiError(
        409,
        "last_version",
        "The version is the artifact's only version.",
      );
  }
}

function parseVisibility(body: Record<string, unknown>): Visibility {
  const value = body.visibility;
  if (value !== "private" && value !== "public") {
    throw new ApiError(
      400,
      "invalid_request",
      'visibility must be "private" or "public".',
      "visibility",
    );
  }
  return value;
}

artifacts.put("/:id/visibility", passkeyOnly, async (c) => {
  const id = artifactIdParam(c);
  parseQuery(c, []);
  const body = await readJsonObject(c);
  rejectUnknownMembers(body, ["visibility"]);
  const visibility = parseVisibility(body);
  const result = await setVisibility(c.env.DB, id, visibility, Date.now());
  if (!result.ok) {
    throw refusal(result.reason);
  }
  return c.json(artifactResource(result.artifact));
});

artifacts.all("/:id/visibility", methodNotAllowed(["PUT"]));

artifacts.post("/:id/pending-versions", async (c) => {
  const id = artifactIdParam(c);
  parseQuery(c, []);
  // The endpoint has no body, so neither the body nor Content-Type is read.
  const result = await startVersion(c.env.DB, c.env.BUCKET, id, Date.now());
  if (!result.ok) {
    throw refusal(result.reason);
  }
  return c.json(
    {
      number: result.pending.number,
      expiresAt: apiTime(result.pending.expiresAt),
    },
    201,
  );
});

artifacts.all("/:id/pending-versions", methodNotAllowed(["POST"]));

artifacts.put("/:id/pending-versions/:n/file", async (c) => {
  const id = artifactIdParam(c);
  const number = versionNumberParam(c, "n");
  const path = parseFilePath(parseQuery(c, ["path"]));
  const size = parseContentLength(c);
  checkFileSize(size);
  // The Content-Type of the request is ignored: R2 gets the type of the path.
  const result = await uploadVersionFile(
    c.env.DB,
    c.env.BUCKET,
    id,
    number,
    path,
    size,
    () => c.req.arrayBuffer(),
    Date.now(),
  );
  if (!result.ok) {
    throw refusal(result.reason);
  }
  return c.json(result.file, result.created ? 201 : 200);
});

artifacts.all("/:id/pending-versions/:n/file", methodNotAllowed(["PUT"]));

artifacts.get("/:id/pending-versions/:n/files", async (c) => {
  const id = artifactIdParam(c);
  const number = versionNumberParam(c, "n");
  parseQuery(c, []);
  const result = await listPendingFiles(c.env.DB, id, number, Date.now());
  if (result.status === "not-found") {
    throw refusal("not-found");
  }
  return c.json({
    number: result.pending.number,
    expiresAt: apiTime(result.pending.expiresAt),
    files: result.files,
    unfinished: result.unfinished,
  });
});

artifacts.all(
  "/:id/pending-versions/:n/files",
  methodNotAllowed(["GET", "HEAD"]),
);

artifacts.post("/:id/versions", async (c) => {
  const id = artifactIdParam(c);
  parseQuery(c, []);
  const body = await readJsonObject(c);
  rejectUnknownMembers(body, ["number", "note"]);
  const number = body.number;
  if (
    typeof number !== "number" ||
    !Number.isSafeInteger(number) ||
    number < 1
  ) {
    throw new ApiError(
      400,
      "invalid_request",
      "number must be a positive integer.",
      "number",
    );
  }
  const note = Object.hasOwn(body, "note")
    ? parseTextField("note", body.note)
    : null;
  const result = await registerPendingVersion(
    c.env.DB,
    c.env.BUCKET,
    id,
    number,
    note,
    Date.now(),
  );
  if (!result.ok) {
    throw refusal(result.reason);
  }
  return c.json(
    versionResource(result.version),
    result.alreadyRegistered ? 200 : 201,
  );
});

artifacts.all("/:id/versions", methodNotAllowed(["POST"]));

artifacts.patch("/:id/versions/:n", async (c) => {
  const id = artifactIdParam(c);
  const number = versionNumberParam(c, "n");
  parseQuery(c, []);
  const body = await readJsonObject(c);
  rejectUnknownMembers(body, ["note"]);
  if (!Object.hasOwn(body, "note")) {
    throw new ApiError(400, "invalid_request", "note is required.", "note");
  }
  const note = parseTextField("note", body.note);
  const result = await updateVersionNote(
    c.env.DB,
    id,
    number,
    note,
    Date.now(),
  );
  if (!result.ok) {
    throw refusal(result.reason);
  }
  return c.json(versionResource(result.version));
});

artifacts.delete("/:id/versions/:n", passkeyOnly, async (c) => {
  const id = artifactIdParam(c);
  const number = versionNumberParam(c, "n");
  parseQuery(c, []);
  const result = await deleteVersion(
    c.env.DB,
    c.env.BUCKET,
    id,
    number,
    Date.now(),
  );
  if (!result.ok) {
    throw refusal(result.reason);
  }
  return c.body(null, 204);
});

artifacts.all("/:id/versions/:n", methodNotAllowed(["PATCH", "DELETE"]));

artifacts.get("/:id/versions/:n/files", async (c) => {
  const id = artifactIdParam(c);
  const number = versionNumberParam(c, "n");
  parseQuery(c, []);
  const result = await listRegisteredVersionFiles(
    c.env.DB,
    c.env.BUCKET,
    id,
    number,
  );
  if (!result.ok) {
    throw refusal(result.reason);
  }
  return c.json({ number, files: result.files });
});

artifacts.all("/:id/versions/:n/files", methodNotAllowed(["GET", "HEAD"]));

function lastSegment(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/**
 * Percent-encodes a value for an RFC 8187 ext-value. encodeURIComponent
 * leaves ' ( ) * as they are, and they are not attr-char; ' also separates
 * the parts of the ext-value.
 */
function encodeExtValue(value: string): string {
  return encodeURIComponent(value).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

artifacts.get("/:id/versions/:n/file", async (c) => {
  const id = artifactIdParam(c);
  const number = versionNumberParam(c, "n");
  const path = downloadFilePath(parseQuery(c, ["path"]));
  const result = await getRegisteredVersionFile(
    c.env.DB,
    c.env.BUCKET,
    id,
    number,
    path,
  );
  if (!result.ok) {
    throw new ApiError(
      404,
      "not_found",
      "The artifact, version or file does not exist.",
    );
  }
  const { file } = result;
  const headers = {
    "Content-Type": "application/octet-stream",
    "Content-Disposition": `attachment; filename*=UTF-8''${encodeExtValue(lastSegment(path))}`,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox; default-src 'none'",
  };
  if (c.req.method === "HEAD") {
    // Hono drops the body of a HEAD response, which would leave the R2 stream
    // unread.
    await file.body.cancel();
    return c.body(null, 200, headers);
  }
  // Content-Length is not set here: Workers ignores it and takes it from the
  // FixedLengthStream, which also ends the response with an error when the
  // body is shorter than the stored size.
  return c.body(
    file.body.pipeThrough(new FixedLengthStream(file.size)),
    200,
    headers,
  );
});

artifacts.all("/:id/versions/:n/file", methodNotAllowed(["GET", "HEAD"]));

export default artifacts;
