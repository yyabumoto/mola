import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { allocateVersionNumber } from "../../src/db/versions";
import { deleteArtifact, deleteVersion } from "../../src/services/deletion";
import {
  registerPendingVersion,
  startVersion,
  uploadVersionFile,
} from "../../src/services/versions";
import { insertArtifact, insertPendingRow, randomArtifactId } from "../helpers";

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

function bytes(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer as ArrayBuffer;
}

async function upload(
  id: string,
  number: number,
  path: string,
  text: string,
  { db = env.DB, bucket = env.BUCKET } = {},
) {
  return uploadVersionFile(
    db,
    bucket,
    id,
    number,
    path,
    new TextEncoder().encode(text).byteLength,
    async () => bytes(text),
    NOW,
  );
}

/** Starts a version and returns its number. */
async function start(id: string): Promise<number> {
  const started = await startVersion(env.DB, env.BUCKET, id, NOW);
  if (!started.ok) {
    throw new Error("start failed");
  }
  return started.pending.number;
}

/** Starts, uploads index.html and app.js, and registers a version. */
async function addVersion(id: string): Promise<number> {
  const number = await start(id);
  await upload(id, number, "index.html", `<p>${number}</p>`);
  await upload(id, number, "app.js", "1;");
  const registered = await registerPendingVersion(
    env.DB,
    env.BUCKET,
    id,
    number,
    null,
    NOW,
  );
  if (!registered.ok) {
    throw new Error("registration failed");
  }
  return number;
}

/** An artifact with count registered versions, numbered from 1. */
async function artifactWithVersions(count: number): Promise<string> {
  const id = randomArtifactId();
  await insertArtifact(id);
  for (let i = 0; i < count; i++) {
    await addVersion(id);
  }
  return id;
}

async function keysOf(prefix: string): Promise<string[]> {
  const { objects } = await env.BUCKET.list({ prefix });
  return objects.map((object) => object.key);
}

async function registeredNumbers(id: string): Promise<number[]> {
  const { results } = await env.DB.prepare(
    "SELECT number FROM versions WHERE artifact_id = ?1 ORDER BY number",
  )
    .bind(id)
    .all<{ number: number }>();
  return results.map((row) => row.number);
}

async function artifactRow(id: string): Promise<unknown> {
  return env.DB.prepare("SELECT id FROM artifacts WHERE id = ?1")
    .bind(id)
    .first();
}

/** env.BUCKET whose delete throws. */
const failingDelete = wrap(env.BUCKET, {
  delete: async () => {
    throw new Error("R2 failed");
  },
});

describe("deleteVersion", () => {
  it("deletes the row and the files of a registered version and keeps its marker", async () => {
    const id = await artifactWithVersions(2);
    expect(await deleteVersion(env.DB, env.BUCKET, id, 2, NOW + 1)).toEqual({
      ok: true,
    });
    expect(await registeredNumbers(id)).toEqual([1]);
    expect(await keysOf(`${id}/2`)).toEqual([`${id}/2`]);
    expect(await keysOf(`${id}/1/`)).toHaveLength(2);
  });

  it("returns last-version for the only registered version without touching R2", async () => {
    const id = await artifactWithVersions(1);
    expect(await deleteVersion(env.DB, failingDelete, id, 1, NOW + 1)).toEqual({
      ok: false,
      reason: "last-version",
    });
    expect(await keysOf(`${id}/1/`)).toHaveLength(2);
  });

  it("finishes a deletion whose R2 step failed when it is sent again, and then returns not-found", async () => {
    const id = await artifactWithVersions(2);
    await expect(
      deleteVersion(env.DB, failingDelete, id, 2, NOW + 1),
    ).rejects.toThrow("R2 failed");
    expect(await registeredNumbers(id)).toEqual([1]);
    expect(await keysOf(`${id}/2/`)).toHaveLength(2);
    expect(await deleteVersion(env.DB, env.BUCKET, id, 2, NOW + 2)).toEqual({
      ok: true,
    });
    expect(await keysOf(`${id}/2`)).toEqual([`${id}/2`]);
    expect(await deleteVersion(env.DB, env.BUCKET, id, 2, NOW + 3)).toEqual({
      ok: false,
      reason: "not-found",
    });
  });

  it("returns not-found without touching R2 for a pending, an expired pending and a number not allocated", async () => {
    const id = await artifactWithVersions(2);
    const pending = await start(id);
    await upload(id, pending, "index.html", "<p>p</p>");
    const expired = await start(id);
    await upload(id, expired, "index.html", "<p>e</p>");
    await env.DB.prepare(
      "UPDATE pending_versions SET created_at = ?3, expires_at = ?4 WHERE artifact_id = ?1 AND number = ?2",
    )
      .bind(id, expired, NOW - 2 * DAY, NOW - DAY)
      .run();
    const before = await keysOf(`${id}/`);
    for (const number of [pending, expired, 99]) {
      expect(
        await deleteVersion(env.DB, failingDelete, id, number, NOW + 1),
      ).toEqual({ ok: false, reason: "not-found" });
    }
    expect(await keysOf(`${id}/`)).toEqual(before);
  });

  it("returns not-found and deletes nothing when a pending row appears after the list of a number that looked unused", async () => {
    const id = await artifactWithVersions(2);
    // Number 3 is allocated and has a marker, as after a start that has not
    // inserted its pending row yet.
    const number = (await allocateVersionNumber(env.DB, id)) as number;
    await env.BUCKET.put(`${id}/${number}`, "");
    const bucket = wrap(env.BUCKET, {
      list: async (options?: R2ListOptions) => {
        // The start inserts its pending row and an upload writes a file
        // before the list.
        await insertPendingRow(id, number, NOW, NOW + DAY);
        await env.BUCKET.put(`${id}/${number}/index.html`, "<p>3</p>");
        return env.BUCKET.list(options);
      },
    });
    expect(await deleteVersion(env.DB, bucket, id, number, NOW + 1)).toEqual({
      ok: false,
      reason: "not-found",
    });
    expect(await keysOf(`${id}/${number}/`)).toEqual([
      `${id}/${number}/index.html`,
    ]);
  });

  it("returns not-found when only the marker of a deleted version remains", async () => {
    const id = await artifactWithVersions(2);
    await deleteVersion(env.DB, env.BUCKET, id, 2, NOW + 1);
    expect(await deleteVersion(env.DB, env.BUCKET, id, 2, NOW + 2)).toEqual({
      ok: false,
      reason: "not-found",
    });
    expect(await keysOf(`${id}/2`)).toEqual([`${id}/2`]);
  });

  it("leaves the file of a late upload whose own deletion failed to the deletion sent again", async () => {
    const id = await artifactWithVersions(1);
    const number = await start(id);
    // The upload writes after the version is registered and deleted, and
    // fails to delete what it wrote.
    const late = wrap(env.BUCKET, {
      put: (async (
        key: string,
        value: Parameters<R2Bucket["put"]>[1],
        options?: R2PutOptions,
      ) => {
        if (key.split("/").length > 2) {
          await upload(id, number, "index.html", "AAAA");
          await registerPendingVersion(
            env.DB,
            env.BUCKET,
            id,
            number,
            null,
            NOW,
          );
          await deleteVersion(env.DB, env.BUCKET, id, number, NOW + 1);
        }
        return env.BUCKET.put(key, value, options);
      }) as R2Bucket["put"],
      delete: async () => {
        throw new Error("R2 failed");
      },
    });
    await expect(
      upload(id, number, "index.html", "BBBB", { bucket: late }),
    ).rejects.toThrow("R2 failed");
    expect(await keysOf(`${id}/${number}/`)).toEqual([
      `${id}/${number}/index.html`,
    ]);
    expect(
      await deleteVersion(env.DB, env.BUCKET, id, number, NOW + 2),
    ).toEqual({ ok: true });
    expect(await keysOf(`${id}/${number}/`)).toEqual([]);
  });
});

describe("deleteArtifact", () => {
  it("deletes the row and every object, markers included", async () => {
    const id = await artifactWithVersions(2);
    const pending = await start(id);
    await upload(id, pending, "index.html", "<p>p</p>");
    expect(await deleteArtifact(env.DB, env.BUCKET, id)).toEqual({ ok: true });
    expect(await artifactRow(id)).toBeNull();
    expect(await keysOf(`${id}/`)).toEqual([]);
  });

  it("finishes a deletion whose R2 step failed when it is sent again, and then returns not-found", async () => {
    const id = await artifactWithVersions(1);
    await expect(deleteArtifact(env.DB, failingDelete, id)).rejects.toThrow(
      "R2 failed",
    );
    expect(await artifactRow(id)).toBeNull();
    expect(await keysOf(`${id}/`)).not.toEqual([]);
    expect(await deleteArtifact(env.DB, env.BUCKET, id)).toEqual({ ok: true });
    expect(await keysOf(`${id}/`)).toEqual([]);
    expect(await deleteArtifact(env.DB, env.BUCKET, id)).toEqual({
      ok: false,
      reason: "not-found",
    });
  });

  it("returns not-found for an ID with neither a row nor objects", async () => {
    expect(
      await deleteArtifact(env.DB, env.BUCKET, randomArtifactId()),
    ).toEqual({ ok: false, reason: "not-found" });
  });
});
