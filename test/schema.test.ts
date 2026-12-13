import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  insertArtifact,
  insertPendingFileRow,
  insertPendingRow,
  insertVersion,
  randomArtifactId,
  randomIdHash,
} from "./helpers";

function insertArtifactWith(
  id: string,
  title: string | null,
  visibility = "private",
): Promise<D1Result> {
  const now = Date.now();
  return env.DB.prepare(
    "INSERT INTO artifacts (id, title, visibility, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)",
  )
    .bind(id, title, visibility, now)
    .run();
}

function insertSessionWith(
  idHash: string,
  {
    method = "passkey",
    createdAt = 1_000,
    lastUsedAt = 1_000,
    expiresAt = 2_000,
  }: {
    method?: string;
    createdAt?: number | string;
    lastUsedAt?: number;
    expiresAt?: number;
  } = {},
): Promise<D1Result> {
  return env.DB.prepare(
    "INSERT INTO sessions (id_hash, method, created_at, last_used_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5)",
  )
    .bind(idHash, method, createdAt, lastUsedAt, expiresAt)
    .run();
}

describe("schema", () => {
  it("has the artifacts and versions tables", async () => {
    const { results } = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table'",
    ).all<{ name: string }>();
    expect(results.map((row) => row.name)).toEqual(
      expect.arrayContaining(["artifacts", "versions"]),
    );
  });

  it("has the sessions table", async () => {
    const { results } = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table'",
    ).all<{ name: string }>();
    expect(results.map((row) => row.name)).toContain("sessions");
  });

  describe("artifacts", () => {
    it("fills defaults when only required columns are inserted", async () => {
      const id = randomArtifactId();
      await insertArtifact(id);
      const row = await env.DB.prepare(
        "SELECT visibility, next_version_number, description, trashed_at FROM artifacts WHERE id = ?1",
      )
        .bind(id)
        .first();
      expect(row).toEqual({
        visibility: "private",
        next_version_number: 1,
        description: null,
        trashed_at: null,
      });
    });

    it("rejects visibility values other than private and public", async () => {
      await expect(
        insertArtifactWith(randomArtifactId(), "Title", "unlisted"),
      ).rejects.toThrow(/constraint failed/);
    });

    it.each([
      ["of 19 characters", "xfhyrmwfppn8yh83svp"],
      ["of 21 characters", "xfhyrmwfppn8yh83svpga"],
      ["containing uppercase", "Xfhyrmwfppn8yh83svpg"],
      ["containing i", "ifhyrmwfppn8yh83svpg"],
      ["containing l", "lfhyrmwfppn8yh83svpg"],
      ["containing o", "ofhyrmwfppn8yh83svpg"],
      ["containing u", "ufhyrmwfppn8yh83svpg"],
      ["containing a symbol", "-fhyrmwfppn8yh83svpg"],
    ])("rejects an ID %s", async (_, id) => {
      await expect(insertArtifactWith(id, "Title")).rejects.toThrow(
        /constraint failed/,
      );
    });

    it("accepts a well-formed ID", async () => {
      await insertArtifactWith("xfhyrmwfppn8yh83svpg", "Title");
      const row = await env.DB.prepare("SELECT id FROM artifacts WHERE id = ?1")
        .bind("xfhyrmwfppn8yh83svpg")
        .first();
      expect(row).toEqual({ id: "xfhyrmwfppn8yh83svpg" });
    });

    it("rejects a NULL title", async () => {
      await expect(
        insertArtifactWith(randomArtifactId(), null),
      ).rejects.toThrow(/constraint failed/);
    });

    it("rejects strings in timestamp columns", async () => {
      await expect(
        env.DB.prepare(
          "INSERT INTO artifacts (id, title, created_at, updated_at) VALUES (?1, ?2, ?3, ?4)",
        )
          .bind(randomArtifactId(), "Title", "yesterday", Date.now())
          .run(),
      ).rejects.toThrow(/cannot store TEXT value in INTEGER column/);
    });
  });

  describe("versions", () => {
    it("rejects a version of a missing artifact", async () => {
      await expect(insertVersion(randomArtifactId(), 1)).rejects.toThrow(
        /constraint failed/,
      );
    });

    it("rejects two versions with the same number for one artifact", async () => {
      const id = randomArtifactId();
      await insertArtifact(id);
      await insertVersion(id, 1);
      await expect(insertVersion(id, 1)).rejects.toThrow(/constraint failed/);
    });

    it("rejects version number 0", async () => {
      const id = randomArtifactId();
      await insertArtifact(id);
      await expect(insertVersion(id, 0)).rejects.toThrow(/constraint failed/);
    });

    it("rejects a version without updated_at", async () => {
      const id = randomArtifactId();
      await insertArtifact(id);
      await expect(
        env.DB.prepare(
          "INSERT INTO versions (artifact_id, number, created_at) VALUES (?1, ?2, ?3)",
        )
          .bind(id, 1, Date.now())
          .run(),
      ).rejects.toThrow(/constraint failed/);
    });

    it("deletes versions when their artifact is deleted", async () => {
      const id = randomArtifactId();
      await insertArtifact(id);
      await insertVersion(id, 1);
      await insertVersion(id, 2);
      await env.DB.prepare("DELETE FROM artifacts WHERE id = ?1")
        .bind(id)
        .run();
      const row = await env.DB.prepare(
        "SELECT count(*) AS count FROM versions WHERE artifact_id = ?1",
      )
        .bind(id)
        .first();
      expect(row).toEqual({ count: 0 });
    });
  });

  describe("sessions", () => {
    it("accepts a well-formed row", async () => {
      const idHash = randomIdHash();
      await insertSessionWith(idHash);
      const row = await env.DB.prepare(
        "SELECT method, created_at, last_used_at, expires_at FROM sessions WHERE id_hash = ?1",
      )
        .bind(idHash)
        .first();
      expect(row).toEqual({
        method: "passkey",
        created_at: 1_000,
        last_used_at: 1_000,
        expires_at: 2_000,
      });
    });

    it.each([
      ["of 63 characters", "a".repeat(63)],
      ["of 65 characters", "a".repeat(65)],
      ["containing uppercase", `A${"a".repeat(63)}`],
      ["containing g", `g${"a".repeat(63)}`],
    ])("rejects an id_hash %s", async (_, idHash) => {
      await expect(insertSessionWith(idHash)).rejects.toThrow(
        /constraint failed/,
      );
    });

    it("rejects a method other than oidc and passkey", async () => {
      await expect(
        insertSessionWith(randomIdHash(), { method: "password" }),
      ).rejects.toThrow(/constraint failed/);
    });

    it("accepts oidc as the method", async () => {
      await insertSessionWith(randomIdHash(), { method: "oidc" });
    });

    it("rejects the same id_hash twice", async () => {
      const idHash = randomIdHash();
      await insertSessionWith(idHash);
      await expect(insertSessionWith(idHash)).rejects.toThrow(
        /constraint failed/,
      );
    });

    it("rejects strings in timestamp columns", async () => {
      await expect(
        insertSessionWith(randomIdHash(), { createdAt: "yesterday" }),
      ).rejects.toThrow(/cannot store TEXT value in INTEGER column/);
    });

    it("rejects last_used_at before created_at", async () => {
      await expect(
        insertSessionWith(randomIdHash(), {
          createdAt: 1_000,
          lastUsedAt: 999,
        }),
      ).rejects.toThrow(/constraint failed/);
    });

    it("rejects expires_at not greater than created_at", async () => {
      await expect(
        insertSessionWith(randomIdHash(), {
          createdAt: 1_000,
          expiresAt: 1_000,
        }),
      ).rejects.toThrow(/constraint failed/);
    });
  });

  describe("pending_versions", () => {
    const CREATED_AT = 1_700_000_000_000;
    const EXPIRES_AT = CREATED_AT + 24 * 60 * 60 * 1000;

    it("has the pending_versions table", async () => {
      const { results } = await env.DB.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table'",
      ).all<{ name: string }>();
      expect(results.map((row) => row.name)).toContain("pending_versions");
    });

    it("rejects a pending version of an artifact that does not exist", async () => {
      await expect(
        insertPendingRow(randomArtifactId(), 1, CREATED_AT, EXPIRES_AT),
      ).rejects.toThrow(/constraint failed/);
    });

    it("rejects two rows with the same number for the same artifact", async () => {
      const id = randomArtifactId();
      await insertArtifact(id);
      await insertPendingRow(id, 1, CREATED_AT, EXPIRES_AT);
      await expect(
        insertPendingRow(id, 1, CREATED_AT, EXPIRES_AT),
      ).rejects.toThrow(/constraint failed/);
    });

    it("rejects number 0", async () => {
      const id = randomArtifactId();
      await insertArtifact(id);
      await expect(
        insertPendingRow(id, 0, CREATED_AT, EXPIRES_AT),
      ).rejects.toThrow(/constraint failed/);
    });

    it("rejects expires_at not greater than created_at", async () => {
      const id = randomArtifactId();
      await insertArtifact(id);
      await expect(
        insertPendingRow(id, 1, CREATED_AT, CREATED_AT),
      ).rejects.toThrow(/constraint failed/);
      await expect(
        insertPendingRow(id, 1, CREATED_AT, CREATED_AT - 1),
      ).rejects.toThrow(/constraint failed/);
    });

    it("rejects a string in a timestamp column", async () => {
      const id = randomArtifactId();
      await insertArtifact(id);
      await expect(
        env.DB.prepare(
          "INSERT INTO pending_versions (artifact_id, number, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)",
        )
          .bind(id, 1, CREATED_AT, "tomorrow")
          .run(),
      ).rejects.toThrow(/cannot store TEXT value in INTEGER column/);
    });

    it("deletes pending versions when the artifact is deleted", async () => {
      const id = randomArtifactId();
      await insertArtifact(id);
      await insertPendingRow(id, 1, CREATED_AT, EXPIRES_AT);
      await insertPendingRow(id, 2, CREATED_AT, EXPIRES_AT);
      await env.DB.prepare("DELETE FROM artifacts WHERE id = ?1")
        .bind(id)
        .run();
      const row = await env.DB.prepare(
        "SELECT count(*) AS count FROM pending_versions WHERE artifact_id = ?1",
      )
        .bind(id)
        .first();
      expect(row).toEqual({ count: 0 });
    });
  });

  describe("pending_version_files", () => {
    const CREATED_AT = 1_700_000_000_000;
    const EXPIRES_AT = CREATED_AT + 24 * 60 * 60 * 1000;

    async function artifactWithPending(): Promise<string> {
      const id = randomArtifactId();
      await insertArtifact(id);
      await insertPendingRow(id, 1, CREATED_AT, EXPIRES_AT);
      return id;
    }

    async function fileCount(id: string): Promise<unknown> {
      return env.DB.prepare(
        "SELECT count(*) AS count FROM pending_version_files WHERE artifact_id = ?1",
      )
        .bind(id)
        .first("count");
    }

    it("has the pending_version_files table", async () => {
      const { results } = await env.DB.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table'",
      ).all<{ name: string }>();
      expect(results.map((row) => row.name)).toContain("pending_version_files");
    });

    it("accepts a reservation and a stored file of a pending version", async () => {
      const id = await artifactWithPending();
      await insertPendingFileRow(id, 1, "index.html", 10, null);
      await insertPendingFileRow(id, 1, "app.js", 0, CREATED_AT);
      const { results } = await env.DB.prepare(
        "SELECT path, size, stored_at FROM pending_version_files WHERE artifact_id = ?1 ORDER BY path",
      )
        .bind(id)
        .all();
      expect(results).toEqual([
        { path: "app.js", size: 0, stored_at: CREATED_AT },
        { path: "index.html", size: 10, stored_at: null },
      ]);
    });

    it("rejects a row for a pending version that does not exist", async () => {
      const id = await artifactWithPending();
      await expect(
        insertPendingFileRow(id, 2, "index.html", 10, null),
      ).rejects.toThrow(/constraint failed/);
      await expect(
        insertPendingFileRow(randomArtifactId(), 1, "index.html", 10, null),
      ).rejects.toThrow(/constraint failed/);
    });

    it("rejects two rows with the same path for the same pending version", async () => {
      const id = await artifactWithPending();
      await insertPendingFileRow(id, 1, "index.html", 10, null);
      await expect(
        insertPendingFileRow(id, 1, "index.html", 10, null),
      ).rejects.toThrow(/constraint failed/);
    });

    it("rejects a negative size", async () => {
      const id = await artifactWithPending();
      await expect(
        insertPendingFileRow(id, 1, "index.html", -1, null),
      ).rejects.toThrow(/constraint failed/);
    });

    it("rejects a string in stored_at", async () => {
      const id = await artifactWithPending();
      await expect(
        env.DB.prepare(
          "INSERT INTO pending_version_files (artifact_id, number, path, size, stored_at) VALUES (?1, ?2, ?3, ?4, ?5)",
        )
          .bind(id, 1, "index.html", 10, "now")
          .run(),
      ).rejects.toThrow(/cannot store TEXT value in INTEGER column/);
    });

    it("deletes the rows when the pending version is deleted", async () => {
      const id = await artifactWithPending();
      await insertPendingFileRow(id, 1, "index.html", 10, CREATED_AT);
      await insertPendingFileRow(id, 1, "app.js", 5, null);
      await env.DB.prepare(
        "DELETE FROM pending_versions WHERE artifact_id = ?1 AND number = 1",
      )
        .bind(id)
        .run();
      expect(await fileCount(id)).toBe(0);
    });

    it("deletes the rows when the artifact is deleted", async () => {
      const id = await artifactWithPending();
      await insertPendingFileRow(id, 1, "index.html", 10, CREATED_AT);
      await env.DB.prepare("DELETE FROM artifacts WHERE id = ?1")
        .bind(id)
        .run();
      expect(await fileCount(id)).toBe(0);
    });
  });
});
