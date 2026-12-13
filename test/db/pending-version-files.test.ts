import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  listPendingFiles,
  markFileStored,
  reserveFile,
} from "../../src/db/pending-version-files";
import { MAX_VERSION_BYTES, MAX_VERSION_FILES } from "../../src/limits";
import {
  insertArtifact,
  insertPendingFileRow,
  insertPendingFileRows,
  insertPendingRow,
  randomArtifactId,
  trashArtifact,
} from "../helpers";

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

/** An artifact with version 1 pending from NOW until NOW + DAY. */
async function artifactWithPending(): Promise<string> {
  const id = randomArtifactId();
  await insertArtifact(id);
  await insertPendingRow(id, 1, NOW, NOW + DAY);
  return id;
}

async function rows(id: string): Promise<unknown[]> {
  const { results } = await env.DB.prepare(
    "SELECT number, path, size, stored_at FROM pending_version_files WHERE artifact_id = ?1 ORDER BY number, path",
  )
    .bind(id)
    .all();
  return results;
}

/** env.DB whose insert into pending_version_files never adds a row. */
function dbWithoutReservations(): D1Database {
  return new Proxy(env.DB, {
    get(target, property) {
      if (property === "prepare") {
        return (query: string) =>
          target.prepare(
            query.startsWith("INSERT INTO pending_version_files")
              ? `${query} AND 0`
              : query,
          );
      }
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

describe("reserveFile", () => {
  it("adds a reservation that is not stored", async () => {
    const id = await artifactWithPending();
    expect(await reserveFile(env.DB, id, 1, "index.html", 10, NOW)).toEqual({
      ok: true,
      alreadyStored: false,
    });
    expect(await rows(id)).toEqual([
      { number: 1, path: "index.html", size: 10, stored_at: null },
    ]);
  });

  it("adds no row when the path is reserved again with the same size", async () => {
    const id = await artifactWithPending();
    await reserveFile(env.DB, id, 1, "index.html", 10, NOW);
    expect(await reserveFile(env.DB, id, 1, "index.html", 10, NOW + 1)).toEqual(
      { ok: true, alreadyStored: false },
    );
    expect(await rows(id)).toHaveLength(1);
  });

  it("returns file-exists with the reserved size for another size", async () => {
    const id = await artifactWithPending();
    await reserveFile(env.DB, id, 1, "index.html", 10, NOW);
    expect(await reserveFile(env.DB, id, 1, "index.html", 11, NOW)).toEqual({
      ok: false,
      reason: "file-exists",
      size: 10,
    });
    expect(await rows(id)).toEqual([
      { number: 1, path: "index.html", size: 10, stored_at: null },
    ]);
  });

  it("returns alreadyStored for a stored path with the same size", async () => {
    const id = await artifactWithPending();
    await insertPendingFileRow(id, 1, "index.html", 10, NOW);
    expect(await reserveFile(env.DB, id, 1, "index.html", 10, NOW + 1)).toEqual(
      { ok: true, alreadyStored: true },
    );
  });

  it("returns file-exists for a stored path with another size", async () => {
    const id = await artifactWithPending();
    await insertPendingFileRow(id, 1, "index.html", 10, NOW);
    expect(await reserveFile(env.DB, id, 1, "index.html", 0, NOW)).toEqual({
      ok: false,
      reason: "file-exists",
      size: 10,
    });
  });

  it("returns not-found without a row for a missing artifact, a number not pending and an expired version", async () => {
    const missing = randomArtifactId();
    expect(await reserveFile(env.DB, missing, 1, "a.html", 1, NOW)).toEqual({
      ok: false,
      reason: "not-found",
    });
    const id = await artifactWithPending();
    expect(await reserveFile(env.DB, id, 2, "a.html", 1, NOW)).toEqual({
      ok: false,
      reason: "not-found",
    });
    expect(await reserveFile(env.DB, id, 1, "a.html", 1, NOW + DAY)).toEqual({
      ok: false,
      reason: "not-found",
    });
    expect(
      await reserveFile(env.DB, id, 1, "a.html", 1, NOW + DAY + 1),
    ).toEqual({ ok: false, reason: "not-found" });
    expect(await rows(id)).toEqual([]);
  });

  it("returns artifact-trashed without a row for an artifact in the trash", async () => {
    const id = await artifactWithPending();
    await trashArtifact(id);
    expect(await reserveFile(env.DB, id, 1, "a.html", 1, NOW)).toEqual({
      ok: false,
      reason: "artifact-trashed",
    });
    expect(await rows(id)).toEqual([]);
  });

  it("returns the state's reason even when the path is already reserved", async () => {
    const trashed = await artifactWithPending();
    await insertPendingFileRow(trashed, 1, "a.html", 1, null);
    await trashArtifact(trashed);
    expect(await reserveFile(env.DB, trashed, 1, "a.html", 1, NOW)).toEqual({
      ok: false,
      reason: "artifact-trashed",
    });

    const expired = await artifactWithPending();
    await insertPendingFileRow(expired, 1, "a.html", 1, null);
    expect(
      await reserveFile(env.DB, expired, 1, "a.html", 1, NOW + DAY),
    ).toEqual({ ok: false, reason: "not-found" });
  });

  it("adds one row for concurrent reservations of the same path", async () => {
    const id = await artifactWithPending();
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        reserveFile(env.DB, id, 1, "index.html", 10, NOW + i),
      ),
    );
    expect(results).toEqual(
      Array.from({ length: 5 }, () => ({ ok: true, alreadyStored: false })),
    );
    expect(await rows(id)).toHaveLength(1);
  });

  it("throws Error when the pending version can receive files but the insert adds no row", async () => {
    const id = await artifactWithPending();
    await expect(
      reserveFile(dbWithoutReservations(), id, 1, "index.html", 10, NOW),
    ).rejects.toThrow(Error);
    expect(await rows(id)).toEqual([]);
  });
});

describe("reserveFile within the limits per version", () => {
  async function count(id: string): Promise<unknown> {
    return env.DB.prepare(
      "SELECT COUNT(*) AS n FROM pending_version_files WHERE artifact_id = ?1",
    )
      .bind(id)
      .first("n");
  }

  async function total(id: string): Promise<unknown> {
    return env.DB.prepare(
      "SELECT SUM(size) AS total FROM pending_version_files WHERE artifact_id = ?1",
    )
      .bind(id)
      .first("total");
  }

  /** A pending version with files reservations, one of them a.html of size 1 and stored when stored is true. */
  async function withFiles(files: number, stored = false): Promise<string> {
    const id = await artifactWithPending();
    await insertPendingFileRow(id, 1, "a.html", 1, stored ? NOW : null);
    await insertPendingFileRows(id, 1, files - 1, 1, null);
    return id;
  }

  /** A pending version whose reservations, a.html of size 1 among them, total size bytes. */
  async function withTotal(size: number): Promise<string> {
    const id = await artifactWithPending();
    await insertPendingFileRow(id, 1, "a.html", 1, null);
    await insertPendingFileRow(id, 1, "b.txt", size - 1, null);
    return id;
  }

  it("reserves the path that makes the limit on files", async () => {
    const id = await withFiles(MAX_VERSION_FILES - 1);
    expect(await reserveFile(env.DB, id, 1, "new.html", 1, NOW)).toEqual({
      ok: true,
      alreadyStored: false,
    });
    expect(await count(id)).toBe(MAX_VERSION_FILES);
  });

  it("returns too-many-files without a row for a new path over the limit on files", async () => {
    const id = await withFiles(MAX_VERSION_FILES);
    expect(await reserveFile(env.DB, id, 1, "new.html", 1, NOW)).toEqual({
      ok: false,
      reason: "too-many-files",
    });
    expect(await count(id)).toBe(MAX_VERSION_FILES);
  });

  it("reserves the path that makes the limit per version, and refuses one byte more with version-too-large", async () => {
    const id = await withTotal(MAX_VERSION_BYTES - 10);
    expect(await reserveFile(env.DB, id, 1, "over.html", 11, NOW)).toEqual({
      ok: false,
      reason: "version-too-large",
    });
    expect(await count(id)).toBe(2);
    expect(await reserveFile(env.DB, id, 1, "new.html", 10, NOW)).toEqual({
      ok: true,
      alreadyStored: false,
    });
    expect(await total(id)).toBe(MAX_VERSION_BYTES);
  });

  it("returns too-many-files when the new path is over both limits", async () => {
    const id = await artifactWithPending();
    await insertPendingFileRows(id, 1, MAX_VERSION_FILES, 1, null);
    expect(
      await reserveFile(env.DB, id, 1, "new.html", MAX_VERSION_BYTES, NOW),
    ).toEqual({ ok: false, reason: "too-many-files" });
  });

  it("does not count a path already reserved again at the limit on files", async () => {
    const reserved = await withFiles(MAX_VERSION_FILES);
    expect(await reserveFile(env.DB, reserved, 1, "a.html", 1, NOW)).toEqual({
      ok: true,
      alreadyStored: false,
    });
    const stored = await withFiles(MAX_VERSION_FILES, true);
    expect(await reserveFile(env.DB, stored, 1, "a.html", 1, NOW)).toEqual({
      ok: true,
      alreadyStored: true,
    });
    expect(await count(reserved)).toBe(MAX_VERSION_FILES);
  });

  it("does not count a path already reserved again at the limit per version", async () => {
    const id = await withTotal(MAX_VERSION_BYTES);
    expect(await reserveFile(env.DB, id, 1, "a.html", 1, NOW)).toEqual({
      ok: true,
      alreadyStored: false,
    });
  });

  it("returns file-exists for a path already reserved with another size at either limit", async () => {
    const files = await withFiles(MAX_VERSION_FILES);
    expect(await reserveFile(env.DB, files, 1, "a.html", 2, NOW)).toEqual({
      ok: false,
      reason: "file-exists",
      size: 1,
    });
    const bytes = await withTotal(MAX_VERSION_BYTES);
    expect(await reserveFile(env.DB, bytes, 1, "a.html", 2, NOW)).toEqual({
      ok: false,
      reason: "file-exists",
      size: 1,
    });
  });

  it("returns the state's reason before the limits", async () => {
    const expired = await withFiles(MAX_VERSION_FILES);
    expect(
      await reserveFile(env.DB, expired, 1, "new.html", 1, NOW + DAY),
    ).toEqual({ ok: false, reason: "not-found" });
    const trashed = await withFiles(MAX_VERSION_FILES);
    await trashArtifact(trashed);
    expect(await reserveFile(env.DB, trashed, 1, "new.html", 1, NOW)).toEqual({
      ok: false,
      reason: "artifact-trashed",
    });
  });

  it("reserves one of concurrent new paths at the last place under the limit on files", async () => {
    const id = await withFiles(MAX_VERSION_FILES - 1);
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        reserveFile(env.DB, id, 1, `new-${i}.html`, 1, NOW),
      ),
    );
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toEqual(
      Array.from({ length: 4 }, () => ({
        ok: false,
        reason: "too-many-files",
      })),
    );
    expect(await count(id)).toBe(MAX_VERSION_FILES);
  });

  it("reserves one of concurrent new paths that each fit the room left under the limit per version", async () => {
    const id = await withTotal(MAX_VERSION_BYTES - 10);
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        reserveFile(env.DB, id, 1, `new-${i}.html`, 10, NOW),
      ),
    );
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toEqual(
      Array.from({ length: 4 }, () => ({
        ok: false,
        reason: "version-too-large",
      })),
    );
    expect(await total(id)).toBe(MAX_VERSION_BYTES);
  });

  it("still throws Error when the insert adds no row within the limits", async () => {
    const id = await withFiles(MAX_VERSION_FILES - 1);
    await expect(
      reserveFile(dbWithoutReservations(), id, 1, "new.html", 1, NOW),
    ).rejects.toThrow(Error);
    expect(await count(id)).toBe(MAX_VERSION_FILES - 1);
  });
});

describe("markFileStored", () => {
  it("records the reservation as stored and keeps the first time", async () => {
    const id = await artifactWithPending();
    await insertPendingFileRow(id, 1, "index.html", 10, null);
    expect(await markFileStored(env.DB, id, 1, "index.html", 10, NOW)).toBe(
      true,
    );
    expect(await markFileStored(env.DB, id, 1, "index.html", 10, NOW + 1)).toBe(
      true,
    );
    expect(await rows(id)).toEqual([
      { number: 1, path: "index.html", size: 10, stored_at: NOW },
    ]);
  });

  it("returns false without a reservation, or with another size", async () => {
    const id = await artifactWithPending();
    expect(await markFileStored(env.DB, id, 1, "index.html", 10, NOW)).toBe(
      false,
    );
    await insertPendingFileRow(id, 1, "index.html", 10, null);
    expect(await markFileStored(env.DB, id, 1, "index.html", 11, NOW)).toBe(
      false,
    );
    expect(await rows(id)).toEqual([
      { number: 1, path: "index.html", size: 10, stored_at: null },
    ]);
  });
});

describe("listPendingFiles", () => {
  it("separates stored files from reservations, each in the order of UTF-8 bytes", async () => {
    const id = await artifactWithPending();
    // U+FF5E is 3 bytes in UTF-8 and U+1F600 is 4, so UTF-8 puts ～ first,
    // while UTF-16 puts the surrogate pair of 😀 (0xD83D) first.
    for (const path of ["😀.txt", "～.txt", "b.txt", "B.txt", "a/x.txt"]) {
      await insertPendingFileRow(id, 1, path, path.length, NOW);
    }
    await insertPendingFileRow(id, 1, "z.js", 3, null);
    await insertPendingFileRow(id, 1, "c.js", 4, null);
    expect(await listPendingFiles(env.DB, id, 1, NOW)).toEqual({
      status: "ok",
      pending: {
        artifactId: id,
        number: 1,
        createdAt: NOW,
        expiresAt: NOW + DAY,
      },
      files: [
        { path: "B.txt", size: 5 },
        { path: "a/x.txt", size: 7 },
        { path: "b.txt", size: 5 },
        { path: "～.txt", size: 5 },
        { path: "😀.txt", size: 6 },
      ],
      unfinished: [
        { path: "c.js", size: 4 },
        { path: "z.js", size: 3 },
      ],
    });
  });

  it("returns empty lists for a pending version without reservations", async () => {
    const id = await artifactWithPending();
    const result = await listPendingFiles(env.DB, id, 1, NOW);
    expect(result).toMatchObject({ status: "ok", files: [], unfinished: [] });
  });

  it("returns not-found for a missing artifact, a number not pending and an expired version", async () => {
    expect(await listPendingFiles(env.DB, randomArtifactId(), 1, NOW)).toEqual({
      status: "not-found",
    });
    const id = await artifactWithPending();
    expect(await listPendingFiles(env.DB, id, 2, NOW)).toEqual({
      status: "not-found",
    });
    expect(await listPendingFiles(env.DB, id, 1, NOW + DAY)).toEqual({
      status: "not-found",
    });
  });

  it("lists the files of an artifact in the trash", async () => {
    const id = await artifactWithPending();
    await insertPendingFileRow(id, 1, "index.html", 10, NOW);
    await trashArtifact(id);
    expect(await listPendingFiles(env.DB, id, 1, NOW)).toMatchObject({
      status: "ok",
      files: [{ path: "index.html", size: 10 }],
    });
  });
});
