import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  allocateVersionNumber,
  deleteVersionRow,
  getRegistrationState,
  getVersionNumberState,
  registerVersion,
  updateVersionNote,
} from "../../src/db/versions";
import {
  insertArtifact,
  insertPendingFileRow,
  insertPendingRow,
  insertVersion,
  randomArtifactId,
} from "../helpers";

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

async function nextVersionNumber(artifactId: string): Promise<unknown> {
  return env.DB.prepare(
    "SELECT next_version_number FROM artifacts WHERE id = ?1",
  )
    .bind(artifactId)
    .first("next_version_number");
}

async function deleteVersion(
  artifactId: string,
  number: number,
): Promise<void> {
  await env.DB.prepare(
    "DELETE FROM versions WHERE artifact_id = ?1 AND number = ?2",
  )
    .bind(artifactId, number)
    .run();
}

describe("allocateVersionNumber", () => {
  it("allocates numbers from 1 in order and advances the next number", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    expect(await allocateVersionNumber(env.DB, id)).toBe(1);
    expect(await allocateVersionNumber(env.DB, id)).toBe(2);
    expect(await allocateVersionNumber(env.DB, id)).toBe(3);
    expect(await nextVersionNumber(id)).toBe(4);
  });

  it("counts from 1 for each artifact", async () => {
    const a = randomArtifactId();
    const b = randomArtifactId();
    await insertArtifact(a);
    await insertArtifact(b);
    expect(await allocateVersionNumber(env.DB, a)).toBe(1);
    expect(await allocateVersionNumber(env.DB, b)).toBe(1);
    expect(await allocateVersionNumber(env.DB, a)).toBe(2);
    expect(await allocateVersionNumber(env.DB, b)).toBe(2);
  });

  it("does not reuse the number of a deleted latest version", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    for (let i = 0; i < 3; i++) {
      const number = await allocateVersionNumber(env.DB, id);
      await insertVersion(id, number as number);
    }
    await deleteVersion(id, 3);
    expect(await allocateVersionNumber(env.DB, id)).toBe(4);
  });

  it("does not reset the number to 1 after all versions are deleted", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    for (let i = 0; i < 2; i++) {
      const number = await allocateVersionNumber(env.DB, id);
      await insertVersion(id, number as number);
    }
    await deleteVersion(id, 1);
    await deleteVersion(id, 2);
    expect(await allocateVersionNumber(env.DB, id)).toBe(3);
  });

  it("does not allocate duplicate numbers concurrently", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    const numbers = await Promise.all(
      Array.from({ length: 10 }, () => allocateVersionNumber(env.DB, id)),
    );
    const sorted = numbers.toSorted((x, y) => (x ?? 0) - (y ?? 0));
    expect(sorted).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it("returns null for a missing artifact and leaves artifacts unchanged", async () => {
    const before = await env.DB.prepare(
      "SELECT id, next_version_number FROM artifacts ORDER BY id",
    ).all();
    expect(await allocateVersionNumber(env.DB, randomArtifactId())).toBeNull();
    const after = await env.DB.prepare(
      "SELECT id, next_version_number FROM artifacts ORDER BY id",
    ).all();
    expect(after.results).toEqual(before.results);
  });
});

/** The first check found one stored reservation, index.html, and no title to set. */
const EXPECTED = { fileCount: 1, title: null };

/**
 * An artifact with count allocated numbers, each recorded as pending at NOW
 * with index.html reserved and stored.
 */
async function artifactWithPending(
  count: number,
  insert: (id: string) => Promise<void> = insertArtifact,
): Promise<string> {
  const id = randomArtifactId();
  await insert(id);
  for (let i = 0; i < count; i++) {
    const number = (await allocateVersionNumber(env.DB, id)) as number;
    await insertPendingRow(id, number, NOW, NOW + DAY);
    await insertPendingFileRow(id, number, "index.html", 10, NOW);
  }
  return id;
}

/** Inserts an artifact titled Untitled, as one created without a title. */
async function insertUntitledArtifact(id: string): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO artifacts (id, title, created_at, updated_at) VALUES (?1, 'Untitled', ?2, ?2)",
  )
    .bind(id, NOW)
    .run();
}

async function titleOf(id: string): Promise<unknown> {
  return env.DB.prepare("SELECT title FROM artifacts WHERE id = ?1")
    .bind(id)
    .first("title");
}

async function fileRows(id: string): Promise<unknown[]> {
  const { results } = await env.DB.prepare(
    "SELECT number, path FROM pending_version_files WHERE artifact_id = ?1 ORDER BY number, path",
  )
    .bind(id)
    .all();
  return results;
}

describe("getRegistrationState", () => {
  it("reads the artifact, the pending version and its reservations", async () => {
    const id = await artifactWithPending(1, insertUntitledArtifact);
    await insertPendingFileRow(id, 1, "app.js", 3, null);
    await insertPendingFileRow(id, 1, "INDEX.HTML", 3, NOW);
    expect(await getRegistrationState(env.DB, id, 1, NOW)).toEqual({
      artifact: { title: "Untitled", hasVersions: false },
      registered: null,
      pending: {
        artifactId: id,
        number: 1,
        createdAt: NOW,
        expiresAt: NOW + DAY,
      },
      fileCount: 3,
      unstoredCount: 1,
      hasIndexHtml: true,
      newerExists: false,
    });
  });

  it("reports index.html only when it is stored", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    await insertPendingRow(id, 1, NOW, NOW + DAY);
    await insertPendingFileRow(id, 1, "index.html", 3, null);
    expect(await getRegistrationState(env.DB, id, 1, NOW)).toMatchObject({
      fileCount: 1,
      unstoredCount: 1,
      hasIndexHtml: false,
    });
  });

  it("leaves out an expired pending version and reads registered and newer versions", async () => {
    const id = await artifactWithPending(2);
    await registerVersion(env.DB, id, 2, "two", NOW + 1, EXPECTED);
    const state = await getRegistrationState(env.DB, id, 1, NOW + DAY);
    expect(state).toMatchObject({
      artifact: { hasVersions: true },
      registered: null,
      pending: null,
      newerExists: true,
    });
    expect(
      (await getRegistrationState(env.DB, id, 2, NOW + 2)).registered,
    ).toEqual({
      artifactId: id,
      number: 2,
      note: "two",
      createdAt: NOW + 1,
      updatedAt: NOW + 1,
    });
  });

  it("returns no artifact for a missing artifact", async () => {
    expect(
      await getRegistrationState(env.DB, randomArtifactId(), 1, NOW),
    ).toEqual({
      artifact: null,
      registered: null,
      pending: null,
      fileCount: 0,
      unstoredCount: 0,
      hasIndexHtml: false,
      newerExists: false,
    });
  });
});

describe("registerVersion", () => {
  async function snapshot(id: string): Promise<unknown> {
    const [artifact, versions, pending] = await env.DB.batch([
      env.DB.prepare("SELECT updated_at FROM artifacts WHERE id = ?1").bind(id),
      env.DB.prepare(
        "SELECT number, note, created_at, updated_at FROM versions WHERE artifact_id = ?1 ORDER BY number",
      ).bind(id),
      env.DB.prepare(
        "SELECT number, created_at, expires_at FROM pending_versions WHERE artifact_id = ?1 ORDER BY number",
      ).bind(id),
    ]);
    return {
      updatedAt: (artifact.results[0] as { updated_at: number }).updated_at,
      versions: versions.results,
      pending: pending.results,
    };
  }

  it("inserts the versions row, deletes the pending row and advances the artifact's updated_at", async () => {
    const id = await artifactWithPending(1);
    expect(
      await registerVersion(env.DB, id, 1, "first", NOW + 1, EXPECTED),
    ).toEqual({
      ok: true,
      version: {
        artifactId: id,
        number: 1,
        note: "first",
        createdAt: NOW + 1,
        updatedAt: NOW + 1,
      },
      alreadyRegistered: false,
    });
    expect(await snapshot(id)).toEqual({
      updatedAt: NOW + 1,
      versions: [
        { number: 1, note: "first", created_at: NOW + 1, updated_at: NOW + 1 },
      ],
      pending: [],
    });
  });

  it("returns the first version without changing anything when a registered number is registered again", async () => {
    const id = await artifactWithPending(1);
    await registerVersion(env.DB, id, 1, "first", NOW + 1, EXPECTED);
    const before = await snapshot(id);
    expect(
      await registerVersion(env.DB, id, 1, "second", NOW + 2, EXPECTED),
    ).toEqual({
      ok: true,
      version: {
        artifactId: id,
        number: 1,
        note: "first",
        createdAt: NOW + 1,
        updatedAt: NOW + 1,
      },
      alreadyRegistered: true,
    });
    expect(await snapshot(id)).toEqual(before);
  });

  it("returns not-found without changing anything for an expired number", async () => {
    const id = await artifactWithPending(1);
    const before = await snapshot(id);
    expect(
      await registerVersion(env.DB, id, 1, null, NOW + DAY, EXPECTED),
    ).toEqual({
      ok: false,
      reason: "not-found",
    });
    expect(await snapshot(id)).toEqual(before);
  });

  it("returns not-found for a number that was never started", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    await allocateVersionNumber(env.DB, id);
    const before = await snapshot(id);
    expect(await registerVersion(env.DB, id, 1, null, NOW, EXPECTED)).toEqual({
      ok: false,
      reason: "not-found",
    });
    expect(await registerVersion(env.DB, id, 2, null, NOW, EXPECTED)).toEqual({
      ok: false,
      reason: "not-found",
    });
    expect(await snapshot(id)).toEqual(before);
  });

  it("returns not-found for a number deleted after registration without inserting a versions row", async () => {
    const id = await artifactWithPending(1);
    await registerVersion(env.DB, id, 1, null, NOW + 1, EXPECTED);
    await deleteVersion(id, 1);
    expect(
      await registerVersion(env.DB, id, 1, null, NOW + 2, EXPECTED),
    ).toEqual({
      ok: false,
      reason: "not-found",
    });
    expect(await snapshot(id)).toEqual({
      updatedAt: NOW + 1,
      versions: [],
      pending: [],
    });
  });

  it("returns newer-version-exists when a higher number is registered, keeping the pending row", async () => {
    const id = await artifactWithPending(2);
    await registerVersion(env.DB, id, 2, null, NOW + 1, EXPECTED);
    const before = await snapshot(id);
    expect(
      await registerVersion(env.DB, id, 1, null, NOW + 2, EXPECTED),
    ).toEqual({
      ok: false,
      reason: "newer-version-exists",
    });
    expect(await snapshot(id)).toEqual(before);
  });

  it("registers when a higher number was registered and then deleted", async () => {
    const id = await artifactWithPending(2);
    await registerVersion(env.DB, id, 2, null, NOW + 1, EXPECTED);
    await deleteVersion(id, 2);
    const result = await registerVersion(
      env.DB,
      id,
      1,
      null,
      NOW + 2,
      EXPECTED,
    );
    expect(result).toMatchObject({ ok: true, alreadyRegistered: false });
  });

  it("returns not-found for a missing artifact", async () => {
    expect(
      await registerVersion(env.DB, randomArtifactId(), 1, null, NOW, EXPECTED),
    ).toEqual({ ok: false, reason: "not-found" });
  });

  it("registers only one of concurrent registrations of the same number", async () => {
    const id = await artifactWithPending(1);
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        registerVersion(env.DB, id, 1, `note ${i}`, NOW + 1, EXPECTED),
      ),
    );
    const registered = results.filter(
      (result) => result.ok && !result.alreadyRegistered,
    );
    expect(registered).toHaveLength(1);
    expect(results.every((result) => result.ok)).toBe(true);
    const { versions } = (await snapshot(id)) as { versions: unknown[] };
    expect(versions).toHaveLength(1);
  });

  it("throws Error when nothing is inserted and no reason applies", async () => {
    const id = await artifactWithPending(1);
    let calls = 0;
    // The first batch, the registration, is answered without running it.
    const db = new Proxy(env.DB, {
      get(target, property) {
        if (property === "batch") {
          return (statements: D1PreparedStatement[]) => {
            calls++;
            if (calls === 1) {
              return Promise.resolve(
                statements.map(() => ({
                  success: true,
                  results: [],
                  meta: { changes: 0 },
                })),
              );
            }
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await expect(
      registerVersion(db, id, 1, null, NOW + 1, EXPECTED),
    ).rejects.toThrow(Error);
  });

  it("deletes the reservations of the registered version", async () => {
    const id = await artifactWithPending(2);
    await insertPendingFileRow(id, 1, "app.js", 3, NOW);
    await registerVersion(env.DB, id, 1, null, NOW + 1, {
      fileCount: 2,
      title: null,
    });
    expect(await fileRows(id)).toEqual([{ number: 2, path: "index.html" }]);
  });

  it("returns upload-in-progress without changing anything while a reservation is not stored", async () => {
    const id = await artifactWithPending(1);
    await insertPendingFileRow(id, 1, "app.js", 3, null);
    const before = await snapshot(id);
    expect(
      await registerVersion(env.DB, id, 1, null, NOW + 1, {
        fileCount: 2,
        title: null,
      }),
    ).toEqual({ ok: false, reason: "upload-in-progress" });
    expect(await snapshot(id)).toEqual(before);
    expect(await fileRows(id)).toHaveLength(2);
  });

  it("returns upload-in-progress when the number of reservations differs from the first check", async () => {
    const id = await artifactWithPending(1);
    // A path reserved and stored after the first check, which read one.
    await insertPendingFileRow(id, 1, "app.js", 3, NOW);
    const before = await snapshot(id);
    expect(
      await registerVersion(env.DB, id, 1, null, NOW + 1, EXPECTED),
    ).toEqual({ ok: false, reason: "upload-in-progress" });
    expect(await snapshot(id)).toEqual(before);
  });

  it.each([
    ["no reservation", []],
    ["only INDEX.HTML", ["INDEX.HTML"]],
    ["only a/index.html", ["a/index.html"]],
  ])(
    "returns missing-index-html without changing anything with %s",
    async (_, paths) => {
      const id = randomArtifactId();
      await insertArtifact(id);
      await allocateVersionNumber(env.DB, id);
      await insertPendingRow(id, 1, NOW, NOW + DAY);
      for (const path of paths) {
        await insertPendingFileRow(id, 1, path, 3, NOW);
      }
      const before = await snapshot(id);
      expect(
        await registerVersion(env.DB, id, 1, null, NOW + 1, {
          fileCount: paths.length,
          title: null,
        }),
      ).toEqual({ ok: false, reason: "missing-index-html" });
      expect(await snapshot(id)).toEqual(before);
    },
  );

  it("classifies a registered number before every other check", async () => {
    const id = await artifactWithPending(2);
    await registerVersion(env.DB, id, 1, null, NOW + 1, EXPECTED);
    await registerVersion(env.DB, id, 2, null, NOW + 2, EXPECTED);
    expect(
      await registerVersion(env.DB, id, 1, "again", NOW + DAY, {
        fileCount: 5,
        title: null,
      }),
    ).toMatchObject({ ok: true, alreadyRegistered: true });
  });

  it("classifies upload-in-progress before missing-index-html and newer-version-exists", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    await allocateVersionNumber(env.DB, id);
    await allocateVersionNumber(env.DB, id);
    await insertPendingRow(id, 1, NOW, NOW + DAY);
    await insertPendingRow(id, 2, NOW, NOW + DAY);
    await insertPendingFileRow(id, 2, "index.html", 3, NOW);
    await registerVersion(env.DB, id, 2, null, NOW + 1, EXPECTED);
    await insertPendingFileRow(id, 1, "app.js", 3, null);
    expect(
      await registerVersion(env.DB, id, 1, null, NOW + 2, {
        fileCount: 1,
        title: null,
      }),
    ).toEqual({ ok: false, reason: "upload-in-progress" });
    await env.DB.prepare(
      "UPDATE pending_version_files SET stored_at = ?2 WHERE artifact_id = ?1",
    )
      .bind(id, NOW)
      .run();
    expect(
      await registerVersion(env.DB, id, 1, null, NOW + 2, {
        fileCount: 1,
        title: null,
      }),
    ).toEqual({ ok: false, reason: "missing-index-html" });
  });

  describe("title", () => {
    it("sets the title of an Untitled artifact at its first version", async () => {
      const id = await artifactWithPending(1, insertUntitledArtifact);
      await registerVersion(env.DB, id, 1, null, NOW + 1, {
        fileCount: 1,
        title: "Report",
      });
      expect(await titleOf(id)).toBe("Report");
    });

    it("keeps the title at a later version", async () => {
      const id = await artifactWithPending(2, insertUntitledArtifact);
      await registerVersion(env.DB, id, 1, null, NOW + 1, EXPECTED);
      await registerVersion(env.DB, id, 2, null, NOW + 2, {
        fileCount: 1,
        title: "Report",
      });
      expect(await titleOf(id)).toBe("Untitled");
    });

    it("keeps a title other than Untitled", async () => {
      const id = await artifactWithPending(1);
      await registerVersion(env.DB, id, 1, null, NOW + 1, {
        fileCount: 1,
        title: "Report",
      });
      expect(await titleOf(id)).toBe("Test artifact");
    });

    it("keeps Untitled when no title is given", async () => {
      const id = await artifactWithPending(1, insertUntitledArtifact);
      await registerVersion(env.DB, id, 1, null, NOW + 1, EXPECTED);
      expect(await titleOf(id)).toBe("Untitled");
    });

    it("keeps the title when the registration is refused", async () => {
      const id = await artifactWithPending(1, insertUntitledArtifact);
      await insertPendingFileRow(id, 1, "app.js", 3, null);
      await registerVersion(env.DB, id, 1, null, NOW + 1, {
        fileCount: 2,
        title: "Report",
      });
      expect(await titleOf(id)).toBe("Untitled");
    });
  });
});

describe("registerVersion with the title of a deleted first version", () => {
  it("sets the title when the only other version was deleted", async () => {
    const id = await artifactWithPending(2, insertUntitledArtifact);
    await registerVersion(env.DB, id, 1, null, NOW + 1, EXPECTED);
    await deleteVersion(id, 1);
    await registerVersion(env.DB, id, 2, null, NOW + 2, {
      fileCount: 1,
      title: "Report",
    });
    expect(await titleOf(id)).toBe("Report");
  });
});

describe("updateVersionNote", () => {
  /** An artifact updated at NOW with version 1 registered at NOW with note "first". */
  async function artifactWithVersion(): Promise<string> {
    const id = await artifactWithPending(1);
    await env.DB.prepare("UPDATE artifacts SET updated_at = ?2 WHERE id = ?1")
      .bind(id, NOW)
      .run();
    await registerVersion(env.DB, id, 1, "first", NOW, EXPECTED);
    return id;
  }

  async function versionRow(id: string): Promise<unknown> {
    return env.DB.prepare(
      "SELECT note, created_at, updated_at FROM versions WHERE artifact_id = ?1 AND number = 1",
    )
      .bind(id)
      .first();
  }

  async function artifactUpdatedAt(id: string): Promise<unknown> {
    return env.DB.prepare("SELECT updated_at FROM artifacts WHERE id = ?1")
      .bind(id)
      .first("updated_at");
  }

  it("changes the note and the version's updated_at, not the artifact's", async () => {
    const id = await artifactWithVersion();
    expect(await updateVersionNote(env.DB, id, 1, "second", NOW + 1)).toEqual({
      ok: true,
      version: {
        artifactId: id,
        number: 1,
        note: "second",
        createdAt: NOW,
        updatedAt: NOW + 1,
      },
    });
    expect(await versionRow(id)).toEqual({
      note: "second",
      created_at: NOW,
      updated_at: NOW + 1,
    });
    expect(await artifactUpdatedAt(id)).toBe(NOW);
  });

  it("keeps updated_at when the note does not change", async () => {
    const id = await artifactWithVersion();
    expect(await updateVersionNote(env.DB, id, 1, "first", NOW + 1)).toEqual({
      ok: true,
      version: {
        artifactId: id,
        number: 1,
        note: "first",
        createdAt: NOW,
        updatedAt: NOW,
      },
    });
  });

  it("removes the note with null", async () => {
    const id = await artifactWithVersion();
    await updateVersionNote(env.DB, id, 1, null, NOW + 1);
    expect(await versionRow(id)).toEqual({
      note: null,
      created_at: NOW,
      updated_at: NOW + 1,
    });
    await updateVersionNote(env.DB, id, 1, null, NOW + 2);
    expect(await versionRow(id)).toMatchObject({ updated_at: NOW + 1 });
  });

  it("returns not-found for a pending number, a number never used and a missing artifact", async () => {
    const id = await artifactWithPending(1);
    expect(await updateVersionNote(env.DB, id, 1, "x", NOW)).toEqual({
      ok: false,
      reason: "not-found",
    });
    expect(await updateVersionNote(env.DB, id, 9, "x", NOW)).toEqual({
      ok: false,
      reason: "not-found",
    });
    expect(
      await updateVersionNote(env.DB, randomArtifactId(), 1, "x", NOW),
    ).toEqual({ ok: false, reason: "not-found" });
  });
});

/**
 * An artifact with updated_at NOW whose numbers 1 to allocated are allocated,
 * and the given numbers registered.
 */
async function artifactWithVersions(
  allocated: number,
  registered: number[],
): Promise<string> {
  const id = randomArtifactId();
  await env.DB.prepare(
    "INSERT INTO artifacts (id, title, next_version_number, created_at, updated_at) VALUES (?1, 'T', ?2, ?3, ?3)",
  )
    .bind(id, allocated + 1, NOW)
    .run();
  for (const number of registered) {
    await insertVersion(id, number);
  }
  return id;
}

async function updatedAt(id: string): Promise<unknown> {
  return env.DB.prepare("SELECT updated_at FROM artifacts WHERE id = ?1")
    .bind(id)
    .first("updated_at");
}

async function registeredNumbers(id: string): Promise<number[]> {
  const { results } = await env.DB.prepare(
    "SELECT number FROM versions WHERE artifact_id = ?1 ORDER BY number",
  )
    .bind(id)
    .all<{ number: number }>();
  return results.map((row) => row.number);
}

describe("deleteVersionRow", () => {
  it("deletes one of two registered versions and advances updated_at", async () => {
    const id = await artifactWithVersions(2, [1, 2]);
    expect(await deleteVersionRow(env.DB, id, 2, NOW + 1)).toEqual({
      status: "deleted",
    });
    expect(await registeredNumbers(id)).toEqual([1]);
    expect(await updatedAt(id)).toBe(NOW + 1);
  });

  it("returns last-version for the only registered version, keeping the row and updated_at, also with a pending version", async () => {
    const id = await artifactWithVersions(2, [1]);
    await insertPendingRow(id, 2, NOW, NOW + DAY);
    expect(await deleteVersionRow(env.DB, id, 1, NOW + 1)).toEqual({
      status: "last-version",
    });
    expect(await registeredNumbers(id)).toEqual([1]);
    expect(await updatedAt(id)).toBe(NOW);
  });

  it("returns absent with the state of a number that has no versions row, keeping updated_at", async () => {
    const id = await artifactWithVersions(5, [1, 2]);
    await insertPendingRow(id, 3, NOW, NOW + DAY);
    await insertPendingRow(id, 4, NOW - 2 * DAY, NOW - DAY);
    expect(await deleteVersionRow(env.DB, id, 2, NOW + 1)).toEqual({
      status: "deleted",
    });
    await env.DB.prepare("UPDATE artifacts SET updated_at = ?2 WHERE id = ?1")
      .bind(id, NOW)
      .run();
    expect(
      await deleteVersionRow(env.DB, randomArtifactId(), 1, NOW + 2),
    ).toEqual({ status: "absent", state: "artifact-not-found" });
    for (const [number, state] of [
      [3, "pending"],
      [4, "pending"],
      [6, "not-allocated"],
      [99, "not-allocated"],
      [2, "unused"],
      [5, "unused"],
    ] as const) {
      expect(await deleteVersionRow(env.DB, id, number, NOW + 2)).toEqual({
        status: "absent",
        state,
      });
    }
    expect(await updatedAt(id)).toBe(NOW);
    expect(await registeredNumbers(id)).toEqual([1]);
  });

  it("deletes one of two versions and refuses the other with last-version when both are deleted at the same time", async () => {
    const id = await artifactWithVersions(2, [1, 2]);
    const results = await Promise.all([
      deleteVersionRow(env.DB, id, 1, NOW + 1),
      deleteVersionRow(env.DB, id, 2, NOW + 1),
    ]);
    expect(results.map((result) => result.status).toSorted()).toEqual([
      "deleted",
      "last-version",
    ]);
    expect(await registeredNumbers(id)).toHaveLength(1);
  });
});

describe("getVersionNumberState", () => {
  it("tells each state of a number", async () => {
    const id = await artifactWithVersions(4, [1]);
    await insertPendingRow(id, 2, NOW, NOW + DAY);
    await insertPendingRow(id, 3, NOW - 2 * DAY, NOW - DAY);
    expect(await getVersionNumberState(env.DB, randomArtifactId(), 1)).toBe(
      "artifact-not-found",
    );
    expect(await getVersionNumberState(env.DB, id, 1)).toBe("registered");
    expect(await getVersionNumberState(env.DB, id, 2)).toBe("pending");
    expect(await getVersionNumberState(env.DB, id, 3)).toBe("pending");
    expect(await getVersionNumberState(env.DB, id, 4)).toBe("unused");
    expect(await getVersionNumberState(env.DB, id, 5)).toBe("not-allocated");
  });
});
