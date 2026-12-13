import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  type Artifact,
  type ArtifactPosition,
  artifactExists,
  createArtifact,
  deleteArtifactRow,
  getArtifactWithVersions,
  listArtifacts,
  setVisibility,
  updateArtifact,
} from "../../src/db/artifacts";
import {
  markFileStored,
  reserveFile,
} from "../../src/db/pending-version-files";
import { insertPendingVersion } from "../../src/db/pending-versions";
import { registerVersion, updateVersionNote } from "../../src/db/versions";
import { createVersionMarker } from "../../src/storage/bundles";
import {
  insertArtifact,
  insertPendingFileRow,
  insertPendingRow,
  insertVersion,
  randomArtifactId,
} from "../helpers";

const NOW = 1_800_000_000_000;

async function artifactRow(
  id: string,
): Promise<Record<string, unknown> | null> {
  return env.DB.prepare(
    "SELECT title, description, visibility, next_version_number, created_at, updated_at, trashed_at FROM artifacts WHERE id = ?1",
  )
    .bind(id)
    .first();
}

/** Inserts an artifact row with the given time. */
async function insertArtifactAt(id: string, updatedAt: number): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO artifacts (id, title, created_at, updated_at) VALUES (?1, 'T', ?2, ?2)",
  )
    .bind(id, updatedAt)
    .run();
}

/** IDs sorted from highest to lowest. */
function descending(ids: string[]): string[] {
  return [...ids].sort().reverse();
}

/**
 * Reads pages until every artifact with a time from floor to floor + 999 has
 * been listed, and returns their IDs in the order listed. Each test uses its
 * own range of times, so other tests' artifacts are left out.
 */
async function listFrom(floor: number, limit: number): Promise<string[]> {
  const ids: string[] = [];
  let after: ArtifactPosition | null = null;
  for (;;) {
    const page: { artifacts: Artifact[]; next: ArtifactPosition | null } =
      await listArtifacts(env.DB, { limit, after });
    for (const artifact of page.artifacts) {
      const time = artifact.updatedAt;
      if (time < floor) {
        return ids;
      }
      if (time < floor + 1000) {
        ids.push(artifact.id);
      }
    }
    if (page.next === null) {
      return ids;
    }
    after = page.next;
  }
}

describe("createArtifact", () => {
  it("inserts a private artifact and returns it", async () => {
    const artifact = await createArtifact(
      env.DB,
      { title: "Report", description: "Q3" },
      NOW,
    );
    expect(artifact).toEqual({
      id: expect.stringMatching(/^[0-9a-hjkmnp-tv-z]{20}$/),
      title: "Report",
      description: "Q3",
      visibility: "private",
      latestVersion: null,
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(await artifactRow(artifact.id)).toEqual({
      title: "Report",
      description: "Q3",
      visibility: "private",
      next_version_number: 1,
      created_at: NOW,
      updated_at: NOW,
      trashed_at: null,
    });
  });

  it("generates the ID again when it is already in use", async () => {
    const taken = randomArtifactId();
    await insertArtifact(taken);
    const fresh = randomArtifactId();
    const ids = [taken, taken, fresh];
    const artifact = await createArtifact(
      env.DB,
      { title: "Report", description: null },
      NOW,
      () => ids.shift() as string,
    );
    expect(artifact.id).toBe(fresh);
    expect((await artifactRow(taken))?.title).toBe("Test artifact");
  });

  it("throws after five IDs in a row are in use", async () => {
    const taken = randomArtifactId();
    await insertArtifact(taken);
    let calls = 0;
    await expect(
      createArtifact(
        env.DB,
        { title: "Report", description: null },
        NOW,
        () => {
          calls++;
          return taken;
        },
      ),
    ).rejects.toThrow();
    expect(calls).toBe(5);
  });
});

describe("listArtifacts", () => {
  it("lists by updated_at, newest first, then by ID, highest first", async () => {
    const base = 9_000_000_000_000_000;
    const older = randomArtifactId();
    const same = [randomArtifactId(), randomArtifactId(), randomArtifactId()];
    const newest = randomArtifactId();
    await insertArtifactAt(older, base);
    for (const id of same) {
      await insertArtifactAt(id, base + 1);
    }
    await insertArtifactAt(newest, base + 2);
    expect(await listFrom(base, 100)).toEqual([
      newest,
      ...descending(same),
      older,
    ]);
  });

  it("returns every artifact exactly once across pages, also when equal times cross a page boundary", async () => {
    const base = 7_000_000_000_000_000;
    const expected: string[] = [];
    for (let time = 3; time >= 0; time--) {
      const ids = [randomArtifactId(), randomArtifactId(), randomArtifactId()];
      for (const id of ids) {
        await insertArtifactAt(id, base + time);
      }
      expected.push(...descending(ids));
    }
    for (const limit of [1, 2, 4, 5]) {
      expect(await listFrom(base, limit)).toEqual(expected);
    }
  });

  it("returns the position of the last item when there is a next page, and null on the last page", async () => {
    const base = 6_000_000_000_000_000;
    const ids = descending([randomArtifactId(), randomArtifactId()]);
    for (const id of ids) {
      await insertArtifactAt(id, base);
    }
    // Starts just after base + 1, past the other tests' later artifacts.
    const first = await listArtifacts(env.DB, {
      limit: 1,
      after: { time: base + 1, id: "00000000000000000000" },
    });
    expect(first.artifacts.map((a) => a.id)).toEqual([ids[0]]);
    expect(first.next).toEqual({ time: base, id: ids[0] });

    const second = await listArtifacts(env.DB, {
      limit: 1,
      after: first.next,
    });
    expect(second.artifacts.map((a) => a.id)).toEqual([ids[1]]);

    const oldest = randomArtifactId();
    await insertArtifactAt(oldest, 1);
    const last = await listArtifacts(env.DB, {
      limit: 1,
      after: { time: 2, id: "00000000000000000000" },
    });
    expect(last).toEqual({
      artifacts: [expect.objectContaining({ id: oldest })],
      next: null,
    });
  });

  it("reports the highest version number as latestVersion, and null without versions", async () => {
    const base = 5_000_000_000_000_000;
    const withVersions = randomArtifactId();
    const without = randomArtifactId();
    await insertArtifactAt(withVersions, base + 1);
    await insertArtifactAt(without, base);
    await insertVersion(withVersions, 1);
    await insertVersion(withVersions, 3);
    const { artifacts } = await listArtifacts(env.DB, {
      limit: 2,
      after: { time: base + 2, id: "00000000000000000000" },
    });
    expect(artifacts.map((a) => [a.id, a.latestVersion])).toEqual([
      [withVersions, 3],
      [without, null],
    ]);
  });
});

describe("getArtifactWithVersions", () => {
  it("returns the artifact and its versions, highest number first", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    await insertVersion(id, 1);
    await insertVersion(id, 4);
    await insertVersion(id, 2);
    const result = await getArtifactWithVersions(env.DB, id);
    expect(result?.artifact.id).toBe(id);
    expect(result?.artifact.latestVersion).toBe(4);
    expect(result?.versions.map((v) => v.number)).toEqual([4, 2, 1]);
    expect(result?.versions[0]).toEqual({
      artifactId: id,
      number: 4,
      note: null,
      createdAt: expect.any(Number),
      updatedAt: expect.any(Number),
    });
  });

  it("returns null for a missing artifact", async () => {
    expect(
      await getArtifactWithVersions(env.DB, randomArtifactId()),
    ).toBeNull();
  });
});

describe("updateArtifact", () => {
  async function created(): Promise<string> {
    const artifact = await createArtifact(
      env.DB,
      { title: "Report", description: "Q3" },
      NOW,
    );
    return artifact.id;
  }

  it("changes only the title", async () => {
    const id = await created();
    const result = await updateArtifact(
      env.DB,
      id,
      { title: "Final" },
      NOW + 1,
    );
    expect(result).toEqual({
      ok: true,
      artifact: expect.objectContaining({
        id,
        title: "Final",
        description: "Q3",
        updatedAt: NOW + 1,
      }),
    });
  });

  it("changes only the description", async () => {
    const id = await created();
    const result = await updateArtifact(
      env.DB,
      id,
      { description: "Q4" },
      NOW + 1,
    );
    expect(
      result.ok && [result.artifact.title, result.artifact.description],
    ).toEqual(["Report", "Q4"]);
  });

  it("changes both, and removes the description with null", async () => {
    const id = await created();
    const result = await updateArtifact(
      env.DB,
      id,
      { title: "Final", description: null },
      NOW + 1,
    );
    expect(
      result.ok && [result.artifact.title, result.artifact.description],
    ).toEqual(["Final", null]);
    expect((await artifactRow(id))?.description).toBeNull();
  });

  it("keeps updated_at when no value changes", async () => {
    const id = await created();
    const result = await updateArtifact(
      env.DB,
      id,
      { title: "Report", description: "Q3" },
      NOW + 1,
    );
    expect(result.ok && result.artifact.updatedAt).toBe(NOW);
    expect((await artifactRow(id))?.updated_at).toBe(NOW);
  });

  it("advances updated_at when one of the values changes", async () => {
    const id = await created();
    await updateArtifact(
      env.DB,
      id,
      { title: "Report", description: null },
      NOW + 1,
    );
    expect((await artifactRow(id))?.updated_at).toBe(NOW + 1);
  });

  it("returns not-found for a missing artifact", async () => {
    expect(
      await updateArtifact(env.DB, randomArtifactId(), { title: "A" }, NOW),
    ).toEqual({ ok: false, reason: "not-found" });
  });
});

describe("setVisibility", () => {
  /** Creates a private artifact with updated_at NOW and the given versions. */
  async function created(versions: number[] = [1]): Promise<string> {
    const artifact = await createArtifact(
      env.DB,
      { title: "Report", description: "Q3" },
      NOW,
    );
    for (const number of versions) {
      await insertVersion(artifact.id, number);
    }
    return artifact.id;
  }

  async function makePublic(id: string): Promise<void> {
    await env.DB.prepare(
      "UPDATE artifacts SET visibility = 'public' WHERE id = ?1",
    )
      .bind(id)
      .run();
  }

  it("makes an artifact with versions public and returns it", async () => {
    const id = await created([1, 3]);
    const result = await setVisibility(env.DB, id, "public", NOW + 1);
    expect(result).toEqual({
      ok: true,
      artifact: {
        id,
        title: "Report",
        description: "Q3",
        visibility: "public",
        latestVersion: 3,
        createdAt: NOW,
        updatedAt: NOW + 1,
      },
    });
    expect(await artifactRow(id)).toEqual(
      expect.objectContaining({ visibility: "public", updated_at: NOW + 1 }),
    );
  });

  it("makes a public artifact private and advances updated_at", async () => {
    const id = await created();
    await makePublic(id);
    const result = await setVisibility(env.DB, id, "private", NOW + 1);
    expect(result.ok && result.artifact.visibility).toBe("private");
    expect(await artifactRow(id)).toEqual(
      expect.objectContaining({ visibility: "private", updated_at: NOW + 1 }),
    );
  });

  it("succeeds and keeps updated_at when the value does not change", async () => {
    const privateId = await created();
    const publicId = await created();
    await makePublic(publicId);
    const toPrivate = await setVisibility(
      env.DB,
      privateId,
      "private",
      NOW + 1,
    );
    const toPublic = await setVisibility(env.DB, publicId, "public", NOW + 1);
    expect(toPrivate.ok && toPrivate.artifact.updatedAt).toBe(NOW);
    expect(toPublic.ok && toPublic.artifact.updatedAt).toBe(NOW);
    expect((await artifactRow(privateId))?.updated_at).toBe(NOW);
    expect((await artifactRow(publicId))?.updated_at).toBe(NOW);
  });

  it("returns no-versions and leaves the row unchanged when an artifact without versions is made public, and makes it private", async () => {
    const id = await created([]);
    const before = await artifactRow(id);
    expect(await setVisibility(env.DB, id, "public", NOW + 1)).toEqual({
      ok: false,
      reason: "no-versions",
    });
    expect(await artifactRow(id)).toEqual(before);
    const result = await setVisibility(env.DB, id, "private", NOW + 1);
    expect(result.ok && result.artifact.visibility).toBe("private");
  });

  it("returns not-found for a missing artifact", async () => {
    for (const visibility of ["public", "private"] as const) {
      expect(
        await setVisibility(env.DB, randomArtifactId(), visibility, NOW),
      ).toEqual({ ok: false, reason: "not-found" });
    }
  });

  it("changes no other column", async () => {
    const id = await created();
    const before = await artifactRow(id);
    await setVisibility(env.DB, id, "public", NOW + 1);
    expect(await artifactRow(id)).toEqual({
      ...before,
      visibility: "public",
      updated_at: NOW + 1,
    });
  });
});

describe("deleteArtifactRow", () => {
  async function count(table: string, id: string): Promise<unknown> {
    return env.DB.prepare(
      `SELECT COUNT(*) AS n FROM ${table} WHERE ${table === "artifacts" ? "id" : "artifact_id"} = ?1`,
    )
      .bind(id)
      .first("n");
  }

  it("deletes the artifact with its versions, pending versions and reservations, and returns true", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    await insertVersion(id, 1);
    await insertVersion(id, 2);
    await insertPendingRow(id, 3, NOW, NOW + 1000);
    await insertPendingFileRow(id, 3, "index.html", 1, null);
    const other = randomArtifactId();
    await insertArtifact(other);
    await insertVersion(other, 1);
    expect(await deleteArtifactRow(env.DB, id)).toBe(true);
    for (const table of [
      "artifacts",
      "versions",
      "pending_versions",
      "pending_version_files",
    ]) {
      expect(await count(table, id)).toBe(0);
    }
    expect(await count("versions", other)).toBe(1);
  });

  it("returns false for a missing artifact", async () => {
    expect(await deleteArtifactRow(env.DB, randomArtifactId())).toBe(false);
  });
});

describe("artifactExists", () => {
  it("returns true for an existing artifact", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    expect(await artifactExists(env.DB, id)).toBe(true);
  });

  it("returns false for a missing artifact and a malformed ID", async () => {
    expect(await artifactExists(env.DB, randomArtifactId())).toBe(false);
    expect(await artifactExists(env.DB, "not-an-id")).toBe(false);
  });
});

describe("an artifact whose trashed_at is not NULL", () => {
  // No code writes trashed_at; such a row is made only by hand.
  async function insertWithTrashedAt(updatedAt: number): Promise<string> {
    const id = randomArtifactId();
    await env.DB.prepare(
      "INSERT INTO artifacts (id, title, created_at, updated_at, trashed_at) VALUES (?1, 'T', ?2, ?2, ?2)",
    )
      .bind(id, updatedAt)
      .run();
    return id;
  }

  it("is listed and read like any other artifact", async () => {
    const base = 4_000_000_000_000_000;
    const id = await insertWithTrashedAt(base);
    expect(await listFrom(base, 100)).toEqual([id]);
    const found = await getArtifactWithVersions(env.DB, id);
    expect(found?.artifact).toEqual({
      id,
      title: "T",
      description: null,
      visibility: "private",
      latestVersion: null,
      createdAt: base,
      updatedAt: base,
    });
    expect(await artifactExists(env.DB, id)).toBe(true);
  });

  it("can be updated, made public and private, and have its version note updated", async () => {
    const id = await insertWithTrashedAt(NOW);
    await insertVersion(id, 1);
    expect((await updateArtifact(env.DB, id, { title: "A" }, NOW + 1)).ok).toBe(
      true,
    );
    expect((await setVisibility(env.DB, id, "public", NOW + 2)).ok).toBe(true);
    expect((await setVisibility(env.DB, id, "private", NOW + 3)).ok).toBe(true);
    expect((await updateVersionNote(env.DB, id, 1, "n", NOW + 4)).ok).toBe(
      true,
    );
  });

  it("can start, reserve, store and register a version", async () => {
    const id = await insertWithTrashedAt(NOW);
    await env.DB.prepare(
      "UPDATE artifacts SET next_version_number = 2 WHERE id = ?1",
    )
      .bind(id)
      .run();
    const marker = await createVersionMarker(env.BUCKET, id, 1);
    expect(marker).not.toBeNull();
    expect(
      await insertPendingVersion(
        env.DB,
        marker as NonNullable<typeof marker>,
        NOW,
      ),
    ).not.toBeNull();
    expect(await reserveFile(env.DB, id, 1, "index.html", 3, NOW + 1)).toEqual({
      ok: true,
      alreadyStored: false,
    });
    expect(await markFileStored(env.DB, id, 1, "index.html", 3, NOW + 1)).toBe(
      true,
    );
    const registered = await registerVersion(env.DB, id, 1, null, NOW + 2, {
      fileCount: 1,
      title: null,
    });
    expect(registered.ok).toBe(true);
  });
});
