import { artifactExists, DEFAULT_TITLE } from "../db/artifacts";
import { markFileStored, reserveFile } from "../db/pending-version-files";
import {
  insertPendingVersion,
  type PendingVersion,
} from "../db/pending-versions";
import {
  allocateVersionNumber,
  getRegistrationState,
  getVersionNumberState,
  type RegisterVersionResult,
  registerVersion,
  registrationOutcome,
  type VersionNumberState,
} from "../db/versions";
import { extractTitle } from "../html/title";
import {
  createVersionMarker,
  deleteVersionFilePaths,
  deleteVersionMarker,
  type FileEntry,
  getFile,
  listVersionFiles,
  putVersionFile,
  type StoredFile,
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
    if (pending !== null) {
      return { ok: true, pending };
    }
    // The artifact existed above. If it has been deleted since, its deletion
    // may have listed its objects before the marker was created, so the
    // marker is deleted here. The marker has no files, as the number never
    // had a pending row, and a deleted artifact gets no more numbers.
    if (
      (await getVersionNumberState(db, artifactId, number)) ===
      "artifact-not-found"
    ) {
      await deleteVersionMarker(bucket, artifactId, number);
      return { ok: false, reason: "not-found" };
    }
    throw new Error(
      `Recording version ${number} of ${artifactId} as pending inserted nothing, and the artifact exists`,
    );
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
        // A file is deleted only after its version or artifact has been
        // deleted. Nothing was written, so there is nothing to delete.
        if (isDeleted(await getVersionNumberState(db, artifactId, number))) {
          return { ok: false, reason: "not-found" };
        }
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
  if (!(await markFileStored(db, artifactId, number, path, size, now))) {
    // The reservation is gone: the version has been registered, or the
    // version or the artifact has been deleted. A deletion that listed the
    // objects before this write did not see the object, so this upload
    // deletes the object it created. When the version is registered, the
    // object is its file, whether this attempt or another one recorded it,
    // and is kept.
    if (
      put.ok &&
      isDeleted(await getVersionNumberState(db, artifactId, number))
    ) {
      await deleteVersionFilePaths(bucket, artifactId, number, [path]);
    }
    return { ok: false, reason: "not-found" };
  }
  return { ok: true, created: true, file };
}

/** Whether the number can never be pending or registered again. */
function isDeleted(state: VersionNumberState): boolean {
  return state === "artifact-not-found" || state === "unused";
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
      // The artifact may have been deleted since the first check.
      const again = await getRegistrationState(db, artifactId, number, now);
      const reason = registrationOutcome(again, state.fileCount);
      if (reason !== null) {
        return reason;
      }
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

export type ListRegisteredVersionFilesResult =
  | { ok: true; files: FileEntry[] }
  | { ok: false; reason: "not-found" };

/**
 * Lists the files of a registered version in ascending order of the UTF-8
 * bytes of their paths. Reads the database before and after listing R2.
 */
export async function listRegisteredVersionFiles(
  db: D1Database,
  bucket: R2Bucket,
  artifactId: string,
  number: number,
): Promise<ListRegisteredVersionFilesResult> {
  // Read first as well, so that R2 is never listed for a number that is not
  // registered, and a pending version whose files are still being uploaded
  // is not listed before it is registered.
  if ((await getVersionNumberState(db, artifactId, number)) !== "registered") {
    return { ok: false, reason: "not-found" };
  }
  const files = await listVersionFiles(bucket, artifactId, number);
  // A deletion removes the row before any file. If the row is still there,
  // no file had been deleted when the list ended, so the list is complete.
  if ((await getVersionNumberState(db, artifactId, number)) !== "registered") {
    return { ok: false, reason: "not-found" };
  }
  return { ok: true, files };
}

export type GetRegisteredVersionFileResult =
  | { ok: true; file: StoredFile }
  | { ok: false; reason: "not-found" };

/** Reads one file of a registered version. Reads the database before R2. */
export async function getRegisteredVersionFile(
  db: D1Database,
  bucket: R2Bucket,
  artifactId: string,
  number: number,
  path: string,
): Promise<GetRegisteredVersionFileResult> {
  if ((await getVersionNumberState(db, artifactId, number)) !== "registered") {
    return { ok: false, reason: "not-found" };
  }
  // Not read again afterwards: a file comes whole or not at all, and a
  // deletion running while the body is sent would not be caught anyway.
  const file = await getFile(bucket, artifactId, number, path);
  if (file === null) {
    return { ok: false, reason: "not-found" };
  }
  return { ok: true, file };
}
