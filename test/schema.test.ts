import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { insertArtifact, insertVersion, randomArtifactId } from "./helpers";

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

describe("schema", () => {
  it("has the artifacts and versions tables", async () => {
    const { results } = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table'",
    ).all<{ name: string }>();
    expect(results.map((row) => row.name)).toEqual(
      expect.arrayContaining(["artifacts", "versions"]),
    );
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
});
