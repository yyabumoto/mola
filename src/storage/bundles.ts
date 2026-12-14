import { contentTypeFor, isValidFilePath } from "./files";

export type FileBody = ArrayBuffer | ArrayBufferView | string | Blob;

const ARTIFACT_ID = /^[0-9a-hjkmnp-tv-z]{20}$/;

function isValidArtifactId(artifactId: string): boolean {
  return ARTIFACT_ID.test(artifactId);
}

function isValidVersion(version: number): boolean {
  return Number.isSafeInteger(version) && version >= 1;
}

function assertArtifactId(artifactId: string): void {
  if (!isValidArtifactId(artifactId)) {
    throw new TypeError(`Invalid artifact ID: ${JSON.stringify(artifactId)}`);
  }
}

function assertVersion(version: number): void {
  if (!isValidVersion(version)) {
    throw new TypeError(`Invalid version number: ${version}`);
  }
}

function isFileBody(body: unknown): body is FileBody {
  return (
    typeof body === "string" ||
    body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body) ||
    body instanceof Blob
  );
}

function versionMarkerKey(artifactId: string, version: number): string {
  return `${artifactId}/${version}`;
}

function versionPrefix(artifactId: string, version: number): string {
  return `${artifactId}/${version}/`;
}

// Headers rather than R2Conditional: the meaning of If-None-Match: * is
// defined by HTTP, while etagDoesNotMatch: "*" is not documented by R2.
function createOnly(): Headers {
  return new Headers({ "If-None-Match": "*" });
}

declare const newVersionMarker: unique symbol;

/**
 * Proof that createVersionMarker has just created the marker of this number,
 * so the number has never been used in storage. Only createVersionMarker
 * makes values of this type.
 */
export interface NewVersionMarker {
  readonly artifactId: string;
  readonly version: number;
  readonly [newVersionMarker]: true;
}

/**
 * Creates the version marker of a number with If-None-Match: *. Returns null
 * when the marker already exists, that is, the number has been used in
 * storage before.
 */
export async function createVersionMarker(
  bucket: R2Bucket,
  artifactId: string,
  version: number,
): Promise<NewVersionMarker | null> {
  assertArtifactId(artifactId);
  assertVersion(version);
  const marker = await bucket.put(versionMarkerKey(artifactId, version), "", {
    onlyIf: createOnly(),
  });
  if (marker === null) {
    return null;
  }
  return { artifactId, version } as NewVersionMarker;
}

export interface FileEntry {
  path: string;
  size: number;
}

export type PutVersionFileResult =
  | { ok: true; file: FileEntry }
  | { ok: false; reason: "file-exists"; file: FileEntry }
  /** The version has no marker; nothing was written. */
  | { ok: false; reason: "no-marker" }
  /** The key existed but was deleted before its size was read; nothing was written. */
  | { ok: false; reason: "gone" };

/**
 * Writes one file of a version create-only. Does not look at the database:
 * the caller checks that the number is a pending version first.
 */
export async function putVersionFile(
  bucket: R2Bucket,
  artifactId: string,
  version: number,
  path: string,
  body: FileBody,
): Promise<PutVersionFileResult> {
  assertArtifactId(artifactId);
  assertVersion(version);
  if (!isValidFilePath(path)) {
    throw new TypeError(`Invalid file path: ${JSON.stringify(path)}`);
  }
  const contentType = contentTypeFor(path);
  if (contentType === null) {
    throw new TypeError(`File type not allowed: ${JSON.stringify(path)}`);
  }
  if (!isFileBody(body)) {
    throw new TypeError(`Unsupported body for ${JSON.stringify(path)}`);
  }

  const markerKey = versionMarkerKey(artifactId, version);
  if ((await bucket.head(markerKey)) === null) {
    return { ok: false, reason: "no-marker" };
  }

  const key = `${versionPrefix(artifactId, version)}${path}`;
  const stored = await bucket.put(key, body, {
    onlyIf: createOnly(),
    httpMetadata: { contentType },
  });
  if (stored !== null) {
    return { ok: true, file: { path, size: stored.size } };
  }
  const existing = await bucket.head(key);
  if (existing === null) {
    return { ok: false, reason: "gone" };
  }
  return {
    ok: false,
    reason: "file-exists",
    file: { path, size: existing.size },
  };
}

export interface StoredFile {
  body: ReadableStream;
  size: number;
  httpEtag: string;
  /** From contentTypeFor(path), never from the stored metadata. */
  contentType: string;
}

/** Reads a file. Returns null when it does not exist or any argument is malformed. */
export async function getFile(
  bucket: R2Bucket,
  artifactId: string,
  version: number,
  path: string,
): Promise<StoredFile | null> {
  if (
    !isValidArtifactId(artifactId) ||
    !isValidVersion(version) ||
    !isValidFilePath(path)
  ) {
    return null;
  }
  const contentType = contentTypeFor(path);
  if (contentType === null) {
    return null;
  }
  const object = await bucket.get(
    `${versionPrefix(artifactId, version)}${path}`,
  );
  if (object === null) {
    return null;
  }
  return {
    body: object.body,
    size: object.size,
    httpEtag: object.httpEtag,
    contentType,
  };
}

/** Every object under the prefix, in key order. */
async function listAll(bucket: R2Bucket, prefix: string): Promise<R2Object[]> {
  const objects: R2Object[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await bucket.list({ prefix, cursor });
    objects.push(...page.objects);
    if (!page.truncated) {
      return objects;
    }
    cursor = page.cursor;
  }
}

/** Compares two strings by their UTF-8 bytes, which is the order of their code points. */
function compareUtf8(a: string, b: string): number {
  // The default string comparison uses UTF-16 code units, which puts
  // characters above U+FFFF before U+E000 to U+FFFF.
  const left = [...a];
  const right = [...b];
  const length = Math.min(left.length, right.length);
  for (let i = 0; i < length; i++) {
    const difference =
      (left[i].codePointAt(0) as number) - (right[i].codePointAt(0) as number);
    if (difference !== 0) {
      return difference;
    }
  }
  return left.length - right.length;
}

/**
 * Lists every file of a version, in ascending order of the UTF-8 bytes of
 * their paths. Empty when the version has no files.
 */
export async function listVersionFiles(
  bucket: R2Bucket,
  artifactId: string,
  version: number,
): Promise<FileEntry[]> {
  assertArtifactId(artifactId);
  assertVersion(version);
  const prefix = versionPrefix(artifactId, version);
  const objects = await listAll(bucket, prefix);
  // R2 documents its list order only as lexicographic, not as byte order.
  return objects
    .map((object) => ({
      path: object.key.slice(prefix.length),
      size: object.size,
    }))
    .sort((a, b) => compareUtf8(a.path, b.path));
}

// R2 delete() accepts at most 1,000 keys per call.
const DELETE_BATCH = 1000;

// Callers list every key before deleting any, because how R2 treats a list
// cursor that points past deleted keys is not documented.
async function deleteKeys(
  bucket: R2Bucket,
  keys: readonly string[],
): Promise<void> {
  for (let i = 0; i < keys.length; i += DELETE_BATCH) {
    await bucket.delete(keys.slice(i, i + DELETE_BATCH));
  }
}

/**
 * Deletes every file of a version and keeps its version marker. Returns the
 * number of keys deleted. Safe to call again.
 */
export async function deleteVersionFiles(
  bucket: R2Bucket,
  artifactId: string,
  version: number,
): Promise<number> {
  assertArtifactId(artifactId);
  assertVersion(version);
  const objects = await listAll(bucket, versionPrefix(artifactId, version));
  const keys = objects.map((object) => object.key);
  await deleteKeys(bucket, keys);
  return keys.length;
}

/**
 * Deletes the given files of a version, in batches of 1,000 keys. Throws
 * TypeError for a malformed ID or number or an empty path. A path is not
 * checked against the file path rules, so a key listed from R2 that breaks
 * them can still be deleted.
 */
export async function deleteVersionFilePaths(
  bucket: R2Bucket,
  artifactId: string,
  version: number,
  paths: readonly string[],
): Promise<void> {
  assertArtifactId(artifactId);
  assertVersion(version);
  if (paths.some((path) => path === "")) {
    throw new TypeError("Empty file path");
  }
  const prefix = versionPrefix(artifactId, version);
  await deleteKeys(
    bucket,
    paths.map((path) => `${prefix}${path}`),
  );
}

/** Deletes the version marker of a version. Throws TypeError for a malformed ID or number. */
export async function deleteVersionMarker(
  bucket: R2Bucket,
  artifactId: string,
  version: number,
): Promise<void> {
  assertArtifactId(artifactId);
  assertVersion(version);
  await bucket.delete(versionMarkerKey(artifactId, version));
}

/**
 * Deletes every object of an artifact, including version markers. Markers are
 * deleted only after every file has been deleted. Returns the number of keys
 * deleted. Safe to call again.
 */
export async function deleteArtifactFiles(
  bucket: R2Bucket,
  artifactId: string,
): Promise<number> {
  assertArtifactId(artifactId);
  const prefix = `${artifactId}/`;
  const objects = await listAll(bucket, prefix);
  const files: string[] = [];
  const markers: string[] = [];
  for (const { key } of objects) {
    (key.includes("/", prefix.length) ? files : markers).push(key);
  }
  // A version that still has files keeps its marker even if this fails part
  // way, so createVersionMarker cannot create the marker again and starting a
  // version cannot take the number and add files next to them.
  await deleteKeys(bucket, files);
  await deleteKeys(bucket, markers);
  return objects.length;
}
