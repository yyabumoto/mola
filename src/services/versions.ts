import { DEFAULT_TITLE, getArtifactState } from "../db/artifacts";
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
  | { ok: false; reason: "not-found" | "artifact-trashed" };

/** Starts a version: allocates a number never used in storage and records it as pending. */
export async function startVersion(
  db: D1Database,
  bucket: R2Bucket,
  artifactId: string,
  now: number,
): Promise<StartVersionResult> {
  // Checked before anything is allocated or written to R2, so an artifact in
  // the trash gets no new objects that permanent deletion would have to race.
  const state = await getArtifactState(db, artifactId);
  if (state === "not-found") {
    return { ok: false, reason: "not-found" };
  }
  if (state === "trashed") {
    return { ok: false, reason: "artifact-trashed" };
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
      // The artifact was not in the trash above, so it has been moved there
      // since. The number and the marker become a gap.
      return { ok: false, reason: "artifact-trashed" };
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
        | "artifact-trashed"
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
  // The trash and the expiry are checked here only. An upload whose
  // reservation succeeded goes on to write its file even if the artifact is
  // moved to the trash or the version expires meanwhile; registration checks
  // both again when it commits.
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
  // An existing object of the same size was written by an earlier attempt
  // of this upload that could not record it.
  if (!put.ok && put.file.size !== size) {
    throw new Error(
      `${artifactId}/${number}/${path} exists in R2 with ${put.file.size} bytes, but it is reserved with ${size}`,
    );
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
