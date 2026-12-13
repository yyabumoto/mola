import { artifactExists, DEFAULT_TITLE } from "../db/artifacts";
import { markFileStored, reserveFile } from "../db/pending-version-files";
import {
  insertPendingVersion,
  type PendingVersion,
} from "../db/pending-versions";
import {
  allocateVersionNumber,
  getRegistrationState,
  type RegisterVersionResult,
  registerVersion,
  registrationOutcome,
} from "../db/versions";
import { extractTitle } from "../html/title";
import {
  createVersionMarker,
  type FileEntry,
  getFile,
  putVersionFile,
} from "../storage/bundles";

export type StartVersionResult =
  | { ok: true; pending: PendingVersion }
  | { ok: false; reason: "not-found" };

/** Starts a version: allocates a number never used in storage and records it as pending. */
export async function startVersion(
  db: D1Database,
  bucket: R2Bucket,
  artifactId: string,
  now: number,
): Promise<StartVersionResult> {
  // Checked before anything is allocated or written to R2, so a deleted
  // artifact gets no new objects.
  if (!(await artifactExists(db, artifactId))) {
    return { ok: false, reason: "not-found" };
  }
  for (;;) {
    const number = await allocateVersionNumber(db, artifactId);
    if (number === null) {
      return { ok: false, reason: "not-found" };
    }
    // A number whose marker exists has been used in storage, for example
    // before the database was restored, so it is skipped.
    const marker = await createVersionMarker(bucket, artifactId, number);
    if (marker === null) {
      continue;
    }
    const pending = await insertPendingVersion(db, marker, now);
    if (pending === null) {
      // The artifact existed above, so it has been deleted since.
      return { ok: false, reason: "not-found" };
    }
    return { ok: true, pending };
  }
}

export type UploadVersionFileResult =
  | { ok: true; created: boolean; file: FileEntry }
  | {
      ok: false;
      reason:
        | "not-found"
        | "length-mismatch"
        | "too-many-files"
        | "version-too-large";
    }
  | { ok: false; reason: "file-exists"; size: number };

/**
 * Uploads one file of a pending version: reserves the path with size, reads
 * the body, writes it to R2 create-only and records the path as stored.
 * created is true when the path was not stored when the upload began.
 * readBody is called only after the reservation has succeeded, so a refused
 * upload does not read its body.
 */
export async function uploadVersionFile(
  db: D1Database,
  bucket: R2Bucket,
  artifactId: string,
  number: number,
  path: string,
  size: number,
  readBody: () => Promise<ArrayBuffer>,
  now: number,
): Promise<UploadVersionFileResult> {
  // The expiry is checked here only. An upload whose reservation succeeded
  // goes on to write its file even if the version expires meanwhile;
  // registration checks it again when it commits.
  const reserved = await reserveFile(db, artifactId, number, path, size, now);
  if (!reserved.ok) {
    return reserved;
  }
  const file = { path, size };
  if (reserved.alreadyStored) {
    return { ok: true, created: false, file };
  }

  const body = await readBody();
  if (body.byteLength !== size) {
    // The reservation stays, so the same upload sent again stores the file.
    return { ok: false, reason: "length-mismatch" };
  }

  const put = await putVersionFile(bucket, artifactId, number, path, body);
  if (!put.ok) {
    switch (put.reason) {
      case "no-marker":
        // Markers are deleted only with their artifact.
        return { ok: false, reason: "not-found" };
      case "gone":
        throw new Error(
          `${artifactId}/${number}/${path} was refused as existing but no longer exists`,
        );
      case "file-exists":
        // An existing object of the same size was written by an earlier
        // attempt of this upload that could not record it.
        if (put.file.size !== size) {
          throw new Error(
            `${artifactId}/${number}/${path} exists in R2 with ${put.file.size} bytes, but it is reserved with ${size}`,
          );
        }
    }
  }
  // false means the version was registered after another attempt of this
  // path stored it. Whether this attempt wrote the object or not, that object
  // is the registered file.
  if (!(await markFileStored(db, artifactId, number, path, size, now))) {
    return { ok: false, reason: "not-found" };
  }
  return { ok: true, created: true, file };
}

/**
 * Registers a pending version after checking its reservations, and gives an
 * artifact still titled Untitled the title of index.html at its first
 * version.
 */
export async function registerPendingVersion(
  db: D1Database,
  bucket: R2Bucket,
  artifactId: string,
  number: number,
  note: string | null,
  now: number,
): Promise<RegisterVersionResult> {
  const state = await getRegistrationState(db, artifactId, number, now);
  const outcome = registrationOutcome(state, state.fileCount);
  if (outcome !== null) {
    return outcome;
  }
  const artifact = state.artifact as NonNullable<typeof state.artifact>;

  // R2 is read outside the batch; the batch checks the title again, so a
  // title set in the meantime is kept.
  let title: string | null = null;
  if (artifact.title === DEFAULT_TITLE && !artifact.hasVersions) {
    const index = await getFile(bucket, artifactId, number, "index.html");
    if (index === null) {
      throw new Error(
        `index.html of version ${number} of ${artifactId} is recorded as stored but is not in R2`,
      );
    }
    title = await extractTitle(index.body);
  }
  return registerVersion(db, artifactId, number, note, now, {
    fileCount: state.fileCount,
    title,
  });
}
