import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { allocateVersionNumber, registerVersion } from "../../src/db/versions";
import {
  insertArtifact,
  insertPendingRow,
  insertVersion,
  randomArtifactId,
  trashArtifact,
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

describe("registerVersion", () => {
  /** An artifact with count allocated numbers, each recorded as pending at NOW. */
  async function artifactWithPending(count: number): Promise<string> {
    const id = randomArtifactId();
    await insertArtifact(id);
    for (let i = 0; i < count; i++) {
      const number = (await allocateVersionNumber(env.DB, id)) as number;
      await insertPendingRow(id, number, NOW, NOW + DAY);
    }
    return id;
  }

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
    expect(await registerVersion(env.DB, id, 1, "first", NOW + 1)).toEqual({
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
    await registerVersion(env.DB, id, 1, "first", NOW + 1);
    const before = await snapshot(id);
    expect(await registerVersion(env.DB, id, 1, "second", NOW + 2)).toEqual({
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
    expect(await registerVersion(env.DB, id, 1, null, NOW + DAY)).toEqual({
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
    expect(await registerVersion(env.DB, id, 1, null, NOW)).toEqual({
      ok: false,
      reason: "not-found",
    });
    expect(await registerVersion(env.DB, id, 2, null, NOW)).toEqual({
      ok: false,
      reason: "not-found",
    });
    expect(await snapshot(id)).toEqual(before);
  });

  it("returns not-found for a number deleted after registration without inserting a versions row", async () => {
    const id = await artifactWithPending(1);
    await registerVersion(env.DB, id, 1, null, NOW + 1);
    await deleteVersion(id, 1);
    expect(await registerVersion(env.DB, id, 1, null, NOW + 2)).toEqual({
      ok: false,
      reason: "not-found",
    });
    expect(await snapshot(id)).toEqual({
      updatedAt: NOW + 1,
      versions: [],
      pending: [],
    });
  });

  it("returns artifact-trashed for an artifact in the trash, keeping the pending row", async () => {
    const id = await artifactWithPending(1);
    await trashArtifact(id);
    const before = await snapshot(id);
    expect(await registerVersion(env.DB, id, 1, null, NOW + 1)).toEqual({
      ok: false,
      reason: "artifact-trashed",
    });
    expect(await snapshot(id)).toEqual(before);
  });

  it("returns newer-version-exists when a higher number is registered, keeping the pending row", async () => {
    const id = await artifactWithPending(2);
    await registerVersion(env.DB, id, 2, null, NOW + 1);
    const before = await snapshot(id);
    expect(await registerVersion(env.DB, id, 1, null, NOW + 2)).toEqual({
      ok: false,
      reason: "newer-version-exists",
    });
    expect(await snapshot(id)).toEqual(before);
  });

  it("registers when a higher number was registered and then deleted", async () => {
    const id = await artifactWithPending(2);
    await registerVersion(env.DB, id, 2, null, NOW + 1);
    await deleteVersion(id, 2);
    const result = await registerVersion(env.DB, id, 1, null, NOW + 2);
    expect(result).toMatchObject({ ok: true, alreadyRegistered: false });
  });

  it("returns not-found for a missing artifact", async () => {
    expect(
      await registerVersion(env.DB, randomArtifactId(), 1, null, NOW),
    ).toEqual({ ok: false, reason: "not-found" });
  });

  it("registers only one of concurrent registrations of the same number", async () => {
    const id = await artifactWithPending(1);
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        registerVersion(env.DB, id, 1, `note ${i}`, NOW + 1),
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
    await expect(registerVersion(db, id, 1, null, NOW + 1)).rejects.toThrow(
      Error,
    );
  });
});
