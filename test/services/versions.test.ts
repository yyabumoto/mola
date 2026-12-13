import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getPendingVersion } from "../../src/db/pending-versions";
import { registerVersion } from "../../src/db/versions";
import { startVersion } from "../../src/services/versions";
import {
  createVersionMarker,
  deleteVersionFiles,
  putVersionFile,
} from "../../src/storage/bundles";
import {
  insertArtifact,
  insertPendingFileRow,
  randomArtifactId,
  trashArtifact,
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

  it("returns artifact-trashed for an artifact in the trash without using a number, a row or an R2 object", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    await trashArtifact(id);
    expect(await startVersion(env.DB, env.BUCKET, id, NOW)).toEqual({
      ok: false,
      reason: "artifact-trashed",
    });
    expect(await nextVersionNumber(id)).toBe(1);
    expect(await pendingNumbers(id)).toEqual([]);
    expect(await keysOf(id)).toEqual([]);
  });

  it("returns artifact-trashed when the artifact is moved to the trash after the check, leaving only the version marker", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    // allocateVersionNumber is the only caller of batch in startVersion.
    const db = wrap(env.DB, {
      batch: async <T>(statements: D1PreparedStatement[]) => {
        const results = await env.DB.batch<T>(statements);
        await trashArtifact(id);
        return results;
      },
    });
    expect(await startVersion(db, env.BUCKET, id, NOW)).toEqual({
      ok: false,
      reason: "artifact-trashed",
    });
    expect(await pendingNumbers(id)).toEqual([]);
    expect(await keysOf(id)).toEqual([`${id}/1`]);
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
