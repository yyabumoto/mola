import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  createArtifact,
  DEFAULT_TITLE,
  deleteArtifactRow,
  getArtifactWithVersions,
  updateArtifact,
} from "../../src/db/artifacts";
import { getPendingVersion } from "../../src/db/pending-versions";
import {
  deleteVersionRow,
  getVersionNumberState,
  registerVersion,
} from "../../src/db/versions";
import { MAX_VERSION_BYTES, MAX_VERSION_FILES } from "../../src/limits";
import { deleteVersion } from "../../src/services/deletion";
import {
  getRegisteredVersionFile,
  listRegisteredVersionFiles,
  registerPendingVersion,
  startVersion,
  uploadVersionFile,
} from "../../src/services/versions";
import {
  createVersionMarker,
  deleteArtifactFiles,
  deleteVersionFiles,
  listVersionFiles,
  putVersionFile,
} from "../../src/storage/bundles";
import {
  insertArtifact,
  insertPendingFileRow,
  insertPendingFileRows,
  randomArtifactId,
} from "../helpers";

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

/** target with some of its methods replaced. */
function wrap<T extends object>(target: T, overrides: Partial<T>): T {
  return new Proxy(target, {
    get(object, property) {
      if (Object.hasOwn(overrides, property)) {
        return overrides[property as keyof T];
      }
      const value = Reflect.get(object, property);
      return typeof value === "function" ? value.bind(object) : value;
    },
  });
}

async function pendingNumbers(artifactId: string): Promise<number[]> {
  const { results } = await env.DB.prepare(
    "SELECT number FROM pending_versions WHERE artifact_id = ?1 ORDER BY number",
  )
    .bind(artifactId)
    .all<{ number: number }>();
  return results.map((row) => row.number);
}

async function nextVersionNumber(artifactId: string): Promise<unknown> {
  return env.DB.prepare(
    "SELECT next_version_number FROM artifacts WHERE id = ?1",
  )
    .bind(artifactId)
    .first("next_version_number");
}

async function keysOf(artifactId: string): Promise<string[]> {
  const { objects } = await env.BUCKET.list({ prefix: `${artifactId}/` });
  return objects.map((object) => object.key);
}

describe("startVersion", () => {
  it("allocates a number and creates the pending row and the version marker", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    expect(await startVersion(env.DB, env.BUCKET, id, NOW)).toEqual({
      ok: true,
      pending: {
        artifactId: id,
        number: 1,
        createdAt: NOW,
        expiresAt: NOW + DAY,
      },
    });
    expect(await pendingNumbers(id)).toEqual([1]);
    expect(await keysOf(id)).toEqual([`${id}/1`]);
    const second = await startVersion(env.DB, env.BUCKET, id, NOW);
    expect(second.ok && second.pending.number).toBe(2);
  });

  it("skips a number that already has a version marker", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    await env.BUCKET.put(`${id}/1`, "");
    await env.BUCKET.put(`${id}/2`, "");
    const result = await startVersion(env.DB, env.BUCKET, id, NOW);
    expect(result.ok && result.pending.number).toBe(3);
    expect(await pendingNumbers(id)).toEqual([3]);
    expect(await nextVersionNumber(id)).toBe(4);
  });

  it("returns not-found for a missing artifact and a malformed ID without creating anything in R2", async () => {
    const id = randomArtifactId();
    expect(await startVersion(env.DB, env.BUCKET, id, NOW)).toEqual({
      ok: false,
      reason: "not-found",
    });
    expect(await keysOf(id)).toEqual([]);
    expect(await startVersion(env.DB, env.BUCKET, "not-an-id", NOW)).toEqual({
      ok: false,
      reason: "not-found",
    });
  });

  it("returns not-found and leaves no object when the artifact is deleted after the number is allocated", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    // allocateVersionNumber is the only caller of batch in startVersion.
    const db = wrap(env.DB, {
      batch: async <T>(statements: D1PreparedStatement[]) => {
        const results = await env.DB.batch<T>(statements);
        await deleteArtifactRow(env.DB, id);
        await deleteArtifactFiles(env.BUCKET, id);
        return results;
      },
    });
    expect(await startVersion(db, env.BUCKET, id, NOW)).toEqual({
      ok: false,
      reason: "not-found",
    });
    expect(await pendingNumbers(id)).toEqual([]);
    expect(await keysOf(id)).toEqual([]);
  });

  it("leaves no version marker when the artifact is deleted around the creation of the marker", async () => {
    /** env.BUCKET that runs before() and after() around the put of a marker. */
    const aroundMarker = (
      before: () => Promise<unknown>,
      after: () => Promise<unknown>,
    ) =>
      wrap(env.BUCKET, {
        put: (async (
          key: string,
          value: Parameters<R2Bucket["put"]>[1],
          options?: R2PutOptions,
        ) => {
          await before();
          const result = await env.BUCKET.put(key, value, options);
          await after();
          return result;
        }) as R2Bucket["put"],
      });

    // The row and the objects are deleted before the marker is created.
    const first = randomArtifactId();
    await insertArtifact(first);
    const bucketA = aroundMarker(
      async () => {
        await deleteArtifactRow(env.DB, first);
        await deleteArtifactFiles(env.BUCKET, first);
      },
      async () => {},
    );
    expect(await startVersion(env.DB, bucketA, first, NOW)).toEqual({
      ok: false,
      reason: "not-found",
    });
    expect(await keysOf(first)).toEqual([]);

    // The row is deleted before the marker is created, and the objects after.
    const second = randomArtifactId();
    await insertArtifact(second);
    const bucketB = aroundMarker(
      () => deleteArtifactRow(env.DB, second),
      () => deleteArtifactFiles(env.BUCKET, second),
    );
    expect(await startVersion(env.DB, bucketB, second, NOW)).toEqual({
      ok: false,
      reason: "not-found",
    });
    expect(await keysOf(second)).toEqual([]);
  });

  it("throws and keeps the version marker when the pending row is not inserted while the artifact exists", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    const db = wrap(env.DB, {
      prepare: (query: string) =>
        env.DB.prepare(
          query.startsWith("INSERT INTO pending_versions")
            ? `${query} AND 0`
            : query,
        ),
    });
    await expect(startVersion(db, env.BUCKET, id, NOW)).rejects.toThrow(Error);
    expect(await keysOf(id)).toEqual([`${id}/1`]);
    expect(await pendingNumbers(id)).toEqual([]);
  });

  it("rethrows an error from creating the version marker without creating a row", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    const bucket = wrap(env.BUCKET, {
      put: async () => {
        throw new Error("put failed");
      },
    });
    await expect(startVersion(env.DB, bucket, id, NOW)).rejects.toThrow(
      "put failed",
    );
    expect(await pendingNumbers(id)).toEqual([]);
    const next = await startVersion(env.DB, env.BUCKET, id, NOW);
    expect(next.ok && next.pending.number).toBe(2);
  });

  it("rethrows an error from inserting the row, keeping the version marker and leaving the number not pending", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    const db = wrap(env.DB, {
      prepare: (query: string) => {
        if (query.startsWith("INSERT INTO pending_versions")) {
          throw new Error("insert failed");
        }
        return env.DB.prepare(query);
      },
    });
    await expect(startVersion(db, env.BUCKET, id, NOW)).rejects.toThrow(
      "insert failed",
    );
    expect(await keysOf(id)).toEqual([`${id}/1`]);
    expect(await getPendingVersion(env.DB, id, 1, NOW)).toEqual({
      status: "not-found",
    });
  });

  it("gives concurrent starts different numbers, each with a row and a version marker", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        startVersion(env.DB, env.BUCKET, id, NOW),
      ),
    );
    const numbers = results
      .map((result) => (result.ok ? result.pending.number : 0))
      .toSorted((x, y) => x - y);
    expect(numbers).toEqual([1, 2, 3, 4, 5]);
    expect(await pendingNumbers(id)).toEqual([1, 2, 3, 4, 5]);
    expect((await keysOf(id)).toSorted()).toEqual(
      numbers.map((number) => `${id}/${number}`).toSorted(),
    );
  });

  it("never makes a registered and deleted number pending again, skipping it even after the counter is rolled back", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    const started = await startVersion(env.DB, env.BUCKET, id, NOW);
    if (!started.ok) {
      throw new Error("start failed");
    }
    const { number } = started.pending;
    await putVersionFile(env.BUCKET, id, number, "index.html", "<p>1</p>");
    await insertPendingFileRow(id, number, "index.html", 8, NOW);
    await registerVersion(env.DB, id, number, null, NOW + 1, {
      fileCount: 1,
      title: null,
    });
    await env.DB.prepare(
      "DELETE FROM versions WHERE artifact_id = ?1 AND number = ?2",
    )
      .bind(id, number)
      .run();
    await deleteVersionFiles(env.BUCKET, id, number);

    expect(await getPendingVersion(env.DB, id, number, NOW + 2)).toEqual({
      status: "not-found",
    });
    expect(
      await registerVersion(env.DB, id, number, null, NOW + 2, {
        fileCount: 1,
        title: null,
      }),
    ).toEqual({
      ok: false,
      reason: "not-found",
    });
    expect(await createVersionMarker(env.BUCKET, id, number)).toBeNull();

    // As after restoring the database to a time before the number was allocated.
    await env.DB.prepare(
      "UPDATE artifacts SET next_version_number = ?2 WHERE id = ?1",
    )
      .bind(id, number)
      .run();
    const restarted = await startVersion(env.DB, env.BUCKET, id, NOW + 3);
    expect(restarted.ok && restarted.pending.number).toBe(number + 1);
    expect(await pendingNumbers(id)).toEqual([number + 1]);
  });
});

function bytes(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer as ArrayBuffer;
}

/** An artifact with a started version, created by insert (title "Test artifact" by default). */
async function artifactWithStarted(
  insert: (id: string) => Promise<void> = insertArtifact,
): Promise<{ id: string; number: number }> {
  const id = randomArtifactId();
  await insert(id);
  const started = await startVersion(env.DB, env.BUCKET, id, NOW);
  if (!started.ok) {
    throw new Error("start failed");
  }
  return { id, number: started.pending.number };
}

/** An artifact with version 1 registered and version 2 started, so version 2 can be deleted once registered. */
async function artifactWithRegisteredAndStarted(): Promise<{
  id: string;
  number: number;
}> {
  const { id, number: first } = await artifactWithStarted();
  await putVersionFile(env.BUCKET, id, first, "index.html", "<p>1</p>");
  await insertPendingFileRow(id, first, "index.html", 8, NOW);
  await registerVersion(env.DB, id, first, null, NOW, {
    fileCount: 1,
    title: null,
  });
  const started = await startVersion(env.DB, env.BUCKET, id, NOW);
  if (!started.ok) {
    throw new Error("start failed");
  }
  return { id, number: started.pending.number };
}

/** Creates an artifact without a title, as POST /artifacts does. Returns its ID. */
async function untitledArtifact(): Promise<{ id: string; number: number }> {
  const artifact = await createArtifact(
    env.DB,
    { title: DEFAULT_TITLE, description: null },
    NOW,
  );
  const started = await startVersion(env.DB, env.BUCKET, artifact.id, NOW);
  if (!started.ok) {
    throw new Error("start failed");
  }
  return { id: artifact.id, number: started.pending.number };
}

function upload(
  id: string,
  number: number,
  path: string,
  text: string,
  {
    now = NOW,
    db = env.DB,
    bucket = env.BUCKET,
    size = new TextEncoder().encode(text).byteLength,
  }: { now?: number; db?: D1Database; bucket?: R2Bucket; size?: number } = {},
) {
  return uploadVersionFile(
    db,
    bucket,
    id,
    number,
    path,
    size,
    async () => bytes(text),
    now,
  );
}

async function reservations(id: string): Promise<unknown[]> {
  const { results } = await env.DB.prepare(
    "SELECT path, size, stored_at FROM pending_version_files WHERE artifact_id = ?1 ORDER BY path",
  )
    .bind(id)
    .all();
  return results;
}

async function stored(
  id: string,
  number: number,
  path: string,
): Promise<string | null> {
  const object = await env.BUCKET.get(`${id}/${number}/${path}`);
  return object === null ? null : object.text();
}

/** env.BUCKET whose put of a file key (not a version marker) runs before() first. */
function bucketBeforeFilePut(before: () => Promise<void>): R2Bucket {
  return wrap(env.BUCKET, {
    put: (async (
      key: string,
      value: Parameters<R2Bucket["put"]>[1],
      options?: R2PutOptions,
    ) => {
      if (key.split("/").length > 2) {
        await before();
      }
      return env.BUCKET.put(key, value, options);
    }) as R2Bucket["put"],
  });
}

/** env.DB that runs before() ahead of the nth call of batch. */
function dbBeforeBatch(nth: number, before: () => Promise<void>): D1Database {
  let calls = 0;
  return wrap(env.DB, {
    batch: (async (statements: D1PreparedStatement[]) => {
      calls++;
      if (calls === nth) {
        await before();
      }
      return env.DB.batch(statements);
    }) as D1Database["batch"],
  });
}

describe("uploadVersionFile", () => {
  it("stores a new file in R2 and records its reservation as stored", async () => {
    const { id, number } = await artifactWithStarted();
    expect(await upload(id, number, "index.html", "<p>1</p>")).toEqual({
      ok: true,
      created: true,
      file: { path: "index.html", size: 8 },
    });
    expect(await stored(id, number, "index.html")).toBe("<p>1</p>");
    const object = await env.BUCKET.head(`${id}/${number}/index.html`);
    expect(object?.httpMetadata?.contentType).toBe("text/html; charset=utf-8");
    expect(await reservations(id)).toEqual([
      { path: "index.html", size: 8, stored_at: NOW },
    ]);
  });

  it("answers an upload of a stored file with created false without reading the body or writing to R2", async () => {
    const { id, number } = await artifactWithStarted();
    await upload(id, number, "index.html", "<p>1</p>");
    let puts = 0;
    const bucket = bucketBeforeFilePut(async () => {
      puts++;
    });
    let reads = 0;
    const result = await uploadVersionFile(
      env.DB,
      bucket,
      id,
      number,
      "index.html",
      8,
      async () => {
        reads++;
        return bytes("<p>1</p>");
      },
      NOW + 1,
    );
    expect(result).toEqual({
      ok: true,
      created: false,
      file: { path: "index.html", size: 8 },
    });
    expect(puts).toBe(0);
    expect(reads).toBe(0);
    expect(await reservations(id)).toEqual([
      { path: "index.html", size: 8, stored_at: NOW },
    ]);
  });

  it("keeps the reservation not stored when recording fails after the put, and stores it when sent again", async () => {
    const { id, number } = await artifactWithStarted();
    const db = wrap(env.DB, {
      prepare: (query: string) => {
        if (query.startsWith("UPDATE pending_version_files")) {
          throw new Error("D1 failed");
        }
        return env.DB.prepare(query);
      },
    });
    await expect(
      upload(id, number, "index.html", "<p>1</p>", { db }),
    ).rejects.toThrow("D1 failed");
    expect(await reservations(id)).toEqual([
      { path: "index.html", size: 8, stored_at: null },
    ]);
    expect(await stored(id, number, "index.html")).toBe("<p>1</p>");
    expect(
      await upload(id, number, "index.html", "<p>1</p>", { now: NOW + 1 }),
    ).toMatchObject({ ok: true, created: true });
    expect(await reservations(id)).toEqual([
      { path: "index.html", size: 8, stored_at: NOW + 1 },
    ]);
  });

  it("keeps the reservation not stored when the put fails, and stores it when sent again", async () => {
    const { id, number } = await artifactWithStarted();
    const bucket = bucketBeforeFilePut(async () => {
      throw new Error("R2 failed");
    });
    await expect(
      upload(id, number, "index.html", "<p>1</p>", { bucket }),
    ).rejects.toThrow("R2 failed");
    expect(await reservations(id)).toEqual([
      { path: "index.html", size: 8, stored_at: null },
    ]);
    expect(await stored(id, number, "index.html")).toBeNull();
    expect(await upload(id, number, "index.html", "<p>1</p>")).toMatchObject({
      ok: true,
      created: true,
    });
    expect(await stored(id, number, "index.html")).toBe("<p>1</p>");
  });

  it("returns length-mismatch when the body is not as long as the size, keeping the reservation", async () => {
    const { id, number } = await artifactWithStarted();
    expect(
      await upload(id, number, "index.html", "<p>1</p>", { size: 9 }),
    ).toEqual({ ok: false, reason: "length-mismatch" });
    expect(await reservations(id)).toEqual([
      { path: "index.html", size: 9, stored_at: null },
    ]);
    expect(await stored(id, number, "index.html")).toBeNull();
    expect(await upload(id, number, "index.html", "<p>12</p>")).toMatchObject({
      ok: true,
      created: true,
    });
  });

  it("returns file-exists with the reserved size for another size", async () => {
    const { id, number } = await artifactWithStarted();
    await upload(id, number, "index.html", "<p>1</p>");
    expect(await upload(id, number, "index.html", "<p>22</p>")).toEqual({
      ok: false,
      reason: "file-exists",
      size: 8,
    });
    expect(await stored(id, number, "index.html")).toBe("<p>1</p>");
  });

  it("returns the reason without writing to R2 for a missing artifact and an expired version", async () => {
    expect(
      await upload(randomArtifactId(), 1, "index.html", "<p>1</p>"),
    ).toEqual({ ok: false, reason: "not-found" });

    const expired = await artifactWithStarted();
    expect(
      await upload(expired.id, expired.number, "index.html", "<p>1</p>", {
        now: NOW + DAY,
      }),
    ).toEqual({ ok: false, reason: "not-found" });
    expect(await keysOf(expired.id)).toEqual([
      `${expired.id}/${expired.number}`,
    ]);
  });

  it.each([
    { reason: "too-many-files", files: MAX_VERSION_FILES, size: 1 },
    // One byte over the limit with the upload of 8 bytes below.
    { reason: "version-too-large", files: 1, size: MAX_VERSION_BYTES - 7 },
  ])(
    "returns $reason for a new path over the limits without reading the body or writing to R2",
    async ({ reason, files, size }) => {
      const { id, number } = await artifactWithStarted();
      await insertPendingFileRows(id, number, files, size, NOW);
      let puts = 0;
      const bucket = bucketBeforeFilePut(async () => {
        puts++;
      });
      let reads = 0;
      const result = await uploadVersionFile(
        env.DB,
        bucket,
        id,
        number,
        "index.html",
        8,
        async () => {
          reads++;
          return bytes("<p>1</p>");
        },
        NOW,
      );
      expect(result).toEqual({ ok: false, reason });
      expect(puts).toBe(0);
      expect(reads).toBe(0);
      expect(await keysOf(id)).toEqual([`${id}/${number}`]);
    },
  );

  it("stores the file of a path reserved but not stored at the limit on files", async () => {
    const { id, number } = await artifactWithStarted();
    await insertPendingFileRows(id, number, MAX_VERSION_FILES - 1, 1, NOW);
    await insertPendingFileRow(id, number, "index.html", 8, null);
    expect(await upload(id, number, "index.html", "<p>1</p>")).toEqual({
      ok: true,
      created: true,
      file: { path: "index.html", size: 8 },
    });
    expect(await stored(id, number, "index.html")).toBe("<p>1</p>");
  });

  it("throws without reading the body or writing to R2 when no reservation was recorded", async () => {
    const { id, number } = await artifactWithStarted();
    const db = wrap(env.DB, {
      prepare: (query: string) =>
        env.DB.prepare(
          query.startsWith("INSERT INTO pending_version_files")
            ? `${query} AND 0`
            : query,
        ),
    });
    let puts = 0;
    const bucket = bucketBeforeFilePut(async () => {
      puts++;
    });
    let reads = 0;
    await expect(
      uploadVersionFile(
        db,
        bucket,
        id,
        number,
        "index.html",
        8,
        async () => {
          reads++;
          return bytes("<p>1</p>");
        },
        NOW,
      ),
    ).rejects.toThrow(Error);
    expect(puts).toBe(0);
    expect(reads).toBe(0);
    expect(await stored(id, number, "index.html")).toBeNull();
  });

  it("returns not-found without writing or throwing when the version marker is deleted after the reservation", async () => {
    const { id, number } = await artifactWithStarted();
    const result = await uploadVersionFile(
      env.DB,
      env.BUCKET,
      id,
      number,
      "index.html",
      8,
      async () => {
        await env.BUCKET.delete(`${id}/${number}`);
        return bytes("<p>1</p>");
      },
      NOW,
    );
    expect(result).toEqual({ ok: false, reason: "not-found" });
    expect(await keysOf(id)).toEqual([]);
  });

  it("deletes the file it created when the artifact row is deleted after the reservation and R2 is not", async () => {
    const { id, number } = await artifactWithStarted();
    const result = await uploadVersionFile(
      env.DB,
      env.BUCKET,
      id,
      number,
      "index.html",
      8,
      async () => {
        await deleteArtifactRow(env.DB, id);
        return bytes("<p>1</p>");
      },
      NOW,
    );
    expect(result).toEqual({ ok: false, reason: "not-found" });
    expect(await keysOf(id)).toEqual([`${id}/${number}`]);
  });

  it("returns not-found and leaves nothing in R2 when the artifact is deleted after the reservation", async () => {
    const { id, number } = await artifactWithStarted();
    const result = await uploadVersionFile(
      env.DB,
      env.BUCKET,
      id,
      number,
      "index.html",
      8,
      async () => {
        await deleteArtifactRow(env.DB, id);
        await deleteArtifactFiles(env.BUCKET, id);
        return bytes("<p>1</p>");
      },
      NOW,
    );
    expect(result).toEqual({ ok: false, reason: "not-found" });
    expect(await keysOf(id)).toEqual([]);
  });

  it("deletes the file of an upload that writes after its version was registered and deleted", async () => {
    const { id, number } = await artifactWithRegisteredAndStarted();
    const bucket = bucketBeforeFilePut(async () => {
      expect(
        await upload(id, number, "index.html", "AAAA", { now: NOW + 1 }),
      ).toMatchObject({ ok: true, created: true });
      expect(
        await registerPendingVersion(
          env.DB,
          env.BUCKET,
          id,
          number,
          null,
          NOW + 2,
        ),
      ).toMatchObject({ ok: true, alreadyRegistered: false });
      expect(await deleteVersionRow(env.DB, id, number, NOW + 3)).toEqual({
        status: "deleted",
      });
      await deleteVersionFiles(env.BUCKET, id, number);
    });
    expect(
      await upload(id, number, "index.html", "BBBB", { now: NOW + 4, bucket }),
    ).toEqual({ ok: false, reason: "not-found" });
    expect(await listVersionFiles(env.BUCKET, id, number)).toEqual([]);
    expect(await env.BUCKET.head(`${id}/${number}`)).not.toBeNull();
  });

  it.each(["version", "artifact"])(
    "returns not-found without throwing when the existing file is deleted with its %s between the put and the head",
    async (target) => {
      const { id, number } = await artifactWithRegisteredAndStarted();
      let heads = 0;
      const bucket = wrap(
        bucketBeforeFilePut(async () => {
          expect(
            await upload(id, number, "index.html", "AAAA", { now: NOW + 1 }),
          ).toMatchObject({ ok: true, created: true });
          expect(
            await registerPendingVersion(
              env.DB,
              env.BUCKET,
              id,
              number,
              null,
              NOW + 2,
            ),
          ).toMatchObject({ ok: true });
        }),
        {
          head: async (key: string) => {
            heads++;
            // The first head reads the marker; the second follows the refused put.
            if (heads === 2) {
              if (target === "version") {
                await deleteVersionRow(env.DB, id, number, NOW + 3);
                await deleteVersionFiles(env.BUCKET, id, number);
              } else {
                await deleteArtifactRow(env.DB, id);
                await deleteArtifactFiles(env.BUCKET, id);
              }
            }
            return env.BUCKET.head(key);
          },
        },
      );
      expect(
        await upload(id, number, "index.html", "BBBB", {
          now: NOW + 4,
          bucket,
        }),
      ).toEqual({ ok: false, reason: "not-found" });
      expect(await listVersionFiles(env.BUCKET, id, number)).toEqual([]);
    },
  );

  it("throws when the existing file of a pending version is deleted between the put and the head", async () => {
    const { id, number } = await artifactWithStarted();
    const key = `${id}/${number}/index.html`;
    await env.BUCKET.put(key, "<p>1</p>");
    let heads = 0;
    const bucket = wrap(env.BUCKET, {
      head: async (k: string) => {
        heads++;
        if (heads === 2) {
          await env.BUCKET.delete(key);
        }
        return env.BUCKET.head(k);
      },
    });
    await expect(
      upload(id, number, "index.html", "<p>1</p>", { bucket }),
    ).rejects.toThrow(Error);
  });

  it("stores the body of one of two concurrent uploads of the same path and answers both with 201", async () => {
    const { id, number } = await artifactWithStarted();
    let arrived = 0;
    let bothArrived = () => {};
    const both = new Promise<void>((resolve) => {
      bothArrived = resolve;
    });
    let aReturned = () => {};
    const aDone = new Promise<void>((resolve) => {
      aReturned = resolve;
    });
    const arrive = async () => {
      arrived++;
      if (arrived === 2) {
        bothArrived();
      }
      await both;
    };
    const bucketA = bucketBeforeFilePut(arrive);
    const bucketB = bucketBeforeFilePut(async () => {
      await arrive();
      await aDone;
    });
    const [a, b] = await Promise.all([
      upload(id, number, "index.html", "AAAA", {
        now: NOW + 1,
        bucket: bucketA,
      }).finally(aReturned),
      upload(id, number, "index.html", "BBBB", {
        now: NOW + 2,
        bucket: bucketB,
      }),
    ]);
    expect(a).toEqual({
      ok: true,
      created: true,
      file: { path: "index.html", size: 4 },
    });
    expect(b).toEqual(a);
    expect(await keysOf(id)).toEqual([
      `${id}/${number}`,
      `${id}/${number}/index.html`,
    ]);
    expect(await stored(id, number, "index.html")).toBe("AAAA");
    expect(await reservations(id)).toEqual([
      { path: "index.html", size: 4, stored_at: NOW + 1 },
    ]);
  });

  it("keeps the file it created when another attempt records it and the version is registered before this upload records it", async () => {
    const { id, number } = await artifactWithStarted();
    // After Y creates the object and before Y records it, X uploads the same
    // path and size, finds the object and records it, and the version is
    // registered.
    const bucket = wrap(env.BUCKET, {
      put: (async (
        key: string,
        value: Parameters<R2Bucket["put"]>[1],
        options?: R2PutOptions,
      ) => {
        const result = await env.BUCKET.put(key, value, options);
        if (key.split("/").length > 2) {
          expect(
            await upload(id, number, "index.html", "AAAA", { now: NOW + 2 }),
          ).toMatchObject({ ok: true, created: true });
          expect(
            await registerPendingVersion(
              env.DB,
              env.BUCKET,
              id,
              number,
              null,
              NOW + 3,
            ),
          ).toMatchObject({ ok: true, alreadyRegistered: false });
        }
        return result;
      }) as R2Bucket["put"],
    });
    expect(
      await upload(id, number, "index.html", "BBBB", { now: NOW + 1, bucket }),
    ).toEqual({ ok: false, reason: "not-found" });
    expect(await stored(id, number, "index.html")).toBe("BBBB");
    expect(await getVersionNumberState(env.DB, id, number)).toBe("registered");
  });

  it("does not delete a file it did not create, even when its version has been deleted, and leaves it to the deletion sent again", async () => {
    const { id, number } = await artifactWithRegisteredAndStarted();
    // Before Y's put, X stores the same path and size, the version is
    // registered, and only its row is deleted, as by a deletion whose R2
    // step has not run yet.
    const bucket = bucketBeforeFilePut(async () => {
      expect(
        await upload(id, number, "index.html", "AAAA", { now: NOW + 1 }),
      ).toMatchObject({ ok: true, created: true });
      expect(
        await registerPendingVersion(
          env.DB,
          env.BUCKET,
          id,
          number,
          null,
          NOW + 2,
        ),
      ).toMatchObject({ ok: true, alreadyRegistered: false });
      expect(await deleteVersionRow(env.DB, id, number, NOW + 3)).toEqual({
        status: "deleted",
      });
    });
    expect(
      await upload(id, number, "index.html", "BBBB", { now: NOW + 4, bucket }),
    ).toEqual({ ok: false, reason: "not-found" });
    expect(await getVersionNumberState(env.DB, id, number)).toBe("unused");
    expect(await stored(id, number, "index.html")).toBe("AAAA");

    expect(
      await deleteVersion(env.DB, env.BUCKET, id, number, NOW + 5),
    ).toEqual({ ok: true });
    expect(await listVersionFiles(env.BUCKET, id, number)).toEqual([]);
  });

  it("returns not-found for an upload whose reservation was deleted by registration before its put, without changing the registered files", async () => {
    const { id, number } = await artifactWithStarted();
    const bucket = bucketBeforeFilePut(async () => {
      expect(
        await upload(id, number, "index.html", "AAAA", { now: NOW + 1 }),
      ).toMatchObject({ ok: true, created: true });
      expect(
        await registerPendingVersion(
          env.DB,
          env.BUCKET,
          id,
          number,
          null,
          NOW + 2,
        ),
      ).toMatchObject({ ok: true, alreadyRegistered: false });
    });
    expect(
      await upload(id, number, "index.html", "BBBB", { now: NOW + 3, bucket }),
    ).toEqual({ ok: false, reason: "not-found" });
    expect(await stored(id, number, "index.html")).toBe("AAAA");
    expect(await listVersionFiles(env.BUCKET, id, number)).toEqual([
      { path: "index.html", size: 4 },
    ]);
  });
});

describe("registerPendingVersion", () => {
  it("registers the version as the latest and deletes its reservations", async () => {
    const { id, number } = await artifactWithStarted();
    await upload(id, number, "index.html", "<p>1</p>");
    await upload(id, number, "app.js", "1;");
    expect(
      await registerPendingVersion(
        env.DB,
        env.BUCKET,
        id,
        number,
        "first",
        NOW + 1,
      ),
    ).toEqual({
      ok: true,
      version: {
        artifactId: id,
        number,
        note: "first",
        createdAt: NOW + 1,
        updatedAt: NOW + 1,
      },
      alreadyRegistered: false,
    });
    const found = await getArtifactWithVersions(env.DB, id);
    expect(found?.artifact.latestVersion).toBe(number);
    expect(await reservations(id)).toEqual([]);
  });

  it("returns upload-in-progress while a reservation is not stored, and registers once it is stored", async () => {
    const { id, number } = await artifactWithStarted();
    await upload(id, number, "index.html", "<p>1</p>");
    await upload(id, number, "app.js", "1;", { size: 3 });
    expect(
      await registerPendingVersion(
        env.DB,
        env.BUCKET,
        id,
        number,
        null,
        NOW + 1,
      ),
    ).toEqual({ ok: false, reason: "upload-in-progress" });
    await upload(id, number, "app.js", "12;");
    expect(
      await registerPendingVersion(
        env.DB,
        env.BUCKET,
        id,
        number,
        null,
        NOW + 2,
      ),
    ).toMatchObject({ ok: true, alreadyRegistered: false });
  });

  it("returns upload-in-progress when a path is reserved and stored after the first check", async () => {
    const { id, number } = await artifactWithStarted();
    await upload(id, number, "index.html", "<p>1</p>");
    // The first batch is the first check; the second is the registration.
    const db = dbBeforeBatch(2, async () => {
      await upload(id, number, "late.js", "1;");
    });
    expect(
      await registerPendingVersion(db, env.BUCKET, id, number, null, NOW + 1),
    ).toEqual({ ok: false, reason: "upload-in-progress" });
    expect(
      await registerPendingVersion(
        env.DB,
        env.BUCKET,
        id,
        number,
        null,
        NOW + 2,
      ),
    ).toMatchObject({ ok: true, alreadyRegistered: false });
  });

  it("returns missing-index-html without index.html", async () => {
    const { id, number } = await artifactWithStarted();
    await upload(id, number, "page.html", "<p>1</p>");
    expect(
      await registerPendingVersion(
        env.DB,
        env.BUCKET,
        id,
        number,
        null,
        NOW + 1,
      ),
    ).toEqual({ ok: false, reason: "missing-index-html" });
  });

  it("gives an Untitled artifact the title of index.html at its first version", async () => {
    const { id, number } = await untitledArtifact();
    await upload(id, number, "index.html", "<title> Q3 &amp; Q4 </title>");
    expect(
      await registerPendingVersion(
        env.DB,
        env.BUCKET,
        id,
        number,
        null,
        NOW + 1,
      ),
    ).toMatchObject({ ok: true });
    const found = await getArtifactWithVersions(env.DB, id);
    expect(found?.artifact.title).toBe("Q3 & Q4");
  });

  it("registers an Untitled artifact whose index.html has no title, keeping Untitled", async () => {
    const { id, number } = await untitledArtifact();
    await upload(id, number, "index.html", "<p>1</p>");
    expect(
      await registerPendingVersion(
        env.DB,
        env.BUCKET,
        id,
        number,
        null,
        NOW + 1,
      ),
    ).toMatchObject({ ok: true, alreadyRegistered: false });
    const found = await getArtifactWithVersions(env.DB, id);
    expect(found?.artifact.title).toBe("Untitled");
  });

  it("keeps a title set after the first check", async () => {
    const { id, number } = await untitledArtifact();
    await upload(id, number, "index.html", "<title>From HTML</title>");
    const db = dbBeforeBatch(2, async () => {
      await updateArtifact(env.DB, id, { title: "Set by hand" }, NOW + 1);
    });
    expect(
      await registerPendingVersion(db, env.BUCKET, id, number, null, NOW + 2),
    ).toMatchObject({ ok: true });
    const found = await getArtifactWithVersions(env.DB, id);
    expect(found?.artifact.title).toBe("Set by hand");
  });

  it("does not read index.html from R2 when the title is not replaced", async () => {
    let gets = 0;
    const bucket = wrap(env.BUCKET, {
      get: (async (key: string) => {
        gets++;
        return env.BUCKET.get(key);
      }) as R2Bucket["get"],
    });

    const titled = await artifactWithStarted();
    await upload(titled.id, titled.number, "index.html", "<title>T</title>");
    await registerPendingVersion(
      env.DB,
      bucket,
      titled.id,
      titled.number,
      null,
      NOW + 1,
    );

    const second = await untitledArtifact();
    await upload(second.id, second.number, "index.html", "<p>1</p>");
    await registerPendingVersion(
      env.DB,
      env.BUCKET,
      second.id,
      second.number,
      null,
      NOW + 1,
    );
    const next = await startVersion(env.DB, env.BUCKET, second.id, NOW + 2);
    if (!next.ok) {
      throw new Error("start failed");
    }
    await upload(
      second.id,
      next.pending.number,
      "index.html",
      "<title>T</title>",
      {
        now: NOW + 2,
      },
    );
    await registerPendingVersion(
      env.DB,
      bucket,
      second.id,
      next.pending.number,
      null,
      NOW + 3,
    );

    expect(gets).toBe(0);
    const found = await getArtifactWithVersions(env.DB, second.id);
    expect(found?.artifact.title).toBe("Untitled");
  });

  it("returns not-found when the artifact is deleted before index.html is read", async () => {
    const { id, number } = await untitledArtifact();
    await upload(id, number, "index.html", "<title>T</title>");
    const bucket = wrap(env.BUCKET, {
      get: (async (key: string) => {
        await deleteArtifactRow(env.DB, id);
        await deleteArtifactFiles(env.BUCKET, id);
        return env.BUCKET.get(key);
      }) as R2Bucket["get"],
    });
    expect(
      await registerPendingVersion(env.DB, bucket, id, number, null, NOW + 1),
    ).toEqual({ ok: false, reason: "not-found" });
  });

  it("throws when index.html is recorded as stored but is not in R2", async () => {
    const { id, number } = await untitledArtifact();
    await upload(id, number, "index.html", "<p>1</p>");
    await env.BUCKET.delete(`${id}/${number}/index.html`);
    await expect(
      registerPendingVersion(env.DB, env.BUCKET, id, number, null, NOW + 1),
    ).rejects.toThrow(Error);
  });
});

/** An artifact with a registered version that has the given files. */
async function registeredWith(
  files: Record<string, string>,
): Promise<{ id: string; number: number }> {
  const { id, number } = await artifactWithStarted();
  for (const [path, text] of Object.entries(files)) {
    expect((await upload(id, number, path, text)).ok).toBe(true);
  }
  const registered = await registerPendingVersion(
    env.DB,
    env.BUCKET,
    id,
    number,
    null,
    NOW,
  );
  expect(registered.ok).toBe(true);
  return { id, number };
}

/** Deletes the versions row only, as a deletion does before it deletes the files. */
async function deleteVersionsRow(id: string, number: number): Promise<void> {
  await env.DB.prepare(
    "DELETE FROM versions WHERE artifact_id = ?1 AND number = ?2",
  )
    .bind(id, number)
    .run();
}

/** env.BUCKET that counts the calls of list and get. */
function countingBucket(): {
  bucket: R2Bucket;
  calls: { list: number; get: number };
} {
  const calls = { list: 0, get: 0 };
  const bucket = wrap(env.BUCKET, {
    list: (async (options?: R2ListOptions) => {
      calls.list++;
      return env.BUCKET.list(options);
    }) as R2Bucket["list"],
    get: (async (key: string) => {
      calls.get++;
      return env.BUCKET.get(key);
    }) as R2Bucket["get"],
  });
  return { bucket, calls };
}

interface NumberCase {
  name: string;
  id: string;
  number: number;
}

/** Version numbers that are not registered, with files in R2 where there can be some. */
async function unregisteredNumbers(): Promise<NumberCase[]> {
  const pending = await artifactWithStarted();
  const uploaded = await upload(pending.id, pending.number, "index.html", "x");
  expect(uploaded.ok).toBe(true);
  const deleted = await registeredWith({ "index.html": "x" });
  await deleteVersionsRow(deleted.id, deleted.number);
  const registered = await registeredWith({ "index.html": "x" });
  return [
    { name: "pending", ...pending },
    { name: "deleted", ...deleted },
    { name: "never used", id: registered.id, number: registered.number + 1 },
    { name: "of a missing artifact", id: randomArtifactId(), number: 1 },
  ];
}

describe("listRegisteredVersionFiles", () => {
  it("returns every file of a registered version", async () => {
    const { id, number } = await registeredWith({
      "index.html": "<p>1</p>",
      "assets/app.js": "1;",
    });
    expect(
      await listRegisteredVersionFiles(env.DB, env.BUCKET, id, number),
    ).toEqual({
      ok: true,
      files: [
        { path: "assets/app.js", size: 2 },
        { path: "index.html", size: 8 },
      ],
    });
  });

  it("returns not-found without listing R2 for a number that is not registered", async () => {
    for (const { name, id, number } of await unregisteredNumbers()) {
      const { bucket, calls } = countingBucket();
      expect(
        await listRegisteredVersionFiles(env.DB, bucket, id, number),
        name,
      ).toEqual({ ok: false, reason: "not-found" });
      expect(calls.list, name).toBe(0);
    }
  });

  it("returns not-found when the version is deleted while R2 is listed", async () => {
    const { id, number } = await registeredWith({ "index.html": "<p>1</p>" });
    const bucket = wrap(env.BUCKET, {
      list: (async (options?: R2ListOptions) => {
        await deleteVersionsRow(id, number);
        return env.BUCKET.list(options);
      }) as R2Bucket["list"],
    });
    expect(
      await listRegisteredVersionFiles(env.DB, bucket, id, number),
    ).toEqual({ ok: false, reason: "not-found" });
  });
});

describe("getRegisteredVersionFile", () => {
  it("returns the body and size of a file of a registered version", async () => {
    const { id, number } = await registeredWith({
      "index.html": "<p>1</p>",
      "assets/app.js": "1;",
    });
    const result = await getRegisteredVersionFile(
      env.DB,
      env.BUCKET,
      id,
      number,
      "assets/app.js",
    );
    if (!result.ok) {
      throw new Error("not found");
    }
    expect(result.file.size).toBe(2);
    expect(await new Response(result.file.body).text()).toBe("1;");
  });

  it("returns not-found without reading R2 for a number that is not registered", async () => {
    for (const { name, id, number } of await unregisteredNumbers()) {
      const { bucket, calls } = countingBucket();
      expect(
        await getRegisteredVersionFile(
          env.DB,
          bucket,
          id,
          number,
          "index.html",
        ),
        name,
      ).toEqual({ ok: false, reason: "not-found" });
      expect(calls.get, name).toBe(0);
    }
  });

  it("returns not-found for a path that a registered version does not have", async () => {
    const { id, number } = await registeredWith({ "index.html": "<p>1</p>" });
    expect(
      await getRegisteredVersionFile(env.DB, env.BUCKET, id, number, "a.html"),
    ).toEqual({ ok: false, reason: "not-found" });
  });
});
