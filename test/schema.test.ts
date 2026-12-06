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

function insertPasskey(credentialId: string): Promise<D1Result> {
  return env.DB.prepare(
    "INSERT INTO passkeys (credential_id, public_key, name, created_at) VALUES (?1, ?2, ?3, ?4)",
  )
    .bind(credentialId, new Uint8Array([1, 2, 3]), "Laptop", Date.now())
    .run();
}

describe("スキーマ", () => {
  it("4 つの表がある", async () => {
    const { results } = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table'",
    ).all<{ name: string }>();
    expect(results.map((row) => row.name)).toEqual(
      expect.arrayContaining(["artifacts", "versions", "passkeys", "sessions"]),
    );
  });

  describe("artifacts", () => {
    it("必須列だけで入れると既定値が入る", async () => {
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

    it("visibility に private と public 以外を入れられない", async () => {
      await expect(
        insertArtifactWith(randomArtifactId(), "Title", "unlisted"),
      ).rejects.toThrow(/constraint failed/);
    });

    it.each([
      ["19 文字", "xfhyrmwfppn8yh83svp"],
      ["21 文字", "xfhyrmwfppn8yh83svpga"],
      ["大文字を含む", "Xfhyrmwfppn8yh83svpg"],
      ["i を含む", "ifhyrmwfppn8yh83svpg"],
      ["l を含む", "lfhyrmwfppn8yh83svpg"],
      ["o を含む", "ofhyrmwfppn8yh83svpg"],
      ["u を含む", "ufhyrmwfppn8yh83svpg"],
      ["記号を含む", "-fhyrmwfppn8yh83svpg"],
    ])("ID が %s と入れられない", async (_, id) => {
      await expect(insertArtifactWith(id, "Title")).rejects.toThrow(
        /constraint failed/,
      );
    });

    it("形式どおりの ID を入れられる", async () => {
      await insertArtifactWith("xfhyrmwfppn8yh83svpg", "Title");
      const row = await env.DB.prepare("SELECT id FROM artifacts WHERE id = ?1")
        .bind("xfhyrmwfppn8yh83svpg")
        .first();
      expect(row).toEqual({ id: "xfhyrmwfppn8yh83svpg" });
    });

    it("title が NULL だと入れられない", async () => {
      await expect(
        insertArtifactWith(randomArtifactId(), null),
      ).rejects.toThrow(/constraint failed/);
    });

    it("時刻の列に文字列を入れられない", async () => {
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
    it("存在しない artifact の版を入れられない", async () => {
      await expect(insertVersion(randomArtifactId(), 1)).rejects.toThrow(
        /constraint failed/,
      );
    });

    it("同じ artifact に同じ番号の版を 2 つ入れられない", async () => {
      const id = randomArtifactId();
      await insertArtifact(id);
      await insertVersion(id, 1);
      await expect(insertVersion(id, 1)).rejects.toThrow(/constraint failed/);
    });

    it("番号 0 の版を入れられない", async () => {
      const id = randomArtifactId();
      await insertArtifact(id);
      await expect(insertVersion(id, 0)).rejects.toThrow(/constraint failed/);
    });

    it("updated_at を省いて版を入れられない", async () => {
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

    it("artifact を削除すると版も消える", async () => {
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

  describe("passkeys", () => {
    it("同じ credential_id のパスキーを 2 つ入れられない", async () => {
      const credentialId = crypto.randomUUID();
      await insertPasskey(credentialId);
      await expect(insertPasskey(credentialId)).rejects.toThrow(
        /constraint failed/,
      );
    });

    it("sign_count を省くと 0 になり、公開鍵はバイト列のまま返る", async () => {
      const credentialId = crypto.randomUUID();
      await insertPasskey(credentialId);
      const row = await env.DB.prepare(
        "SELECT public_key, sign_count, last_used_at FROM passkeys WHERE credential_id = ?1",
      )
        .bind(credentialId)
        .first();
      expect(row).toEqual({
        public_key: [1, 2, 3],
        sign_count: 0,
        last_used_at: null,
      });
    });

    it("sign_count を負の値にできない", async () => {
      const credentialId = crypto.randomUUID();
      await insertPasskey(credentialId);
      await expect(
        env.DB.prepare(
          "UPDATE passkeys SET sign_count = -1 WHERE credential_id = ?1",
        )
          .bind(credentialId)
          .run(),
      ).rejects.toThrow(/constraint failed/);
    });
  });

  describe("sessions", () => {
    it("expires_at を省いてセッションを入れられない", async () => {
      await expect(
        env.DB.prepare("INSERT INTO sessions (id, created_at) VALUES (?1, ?2)")
          .bind(crypto.randomUUID(), Date.now())
          .run(),
      ).rejects.toThrow(/constraint failed/);
    });
  });
});
