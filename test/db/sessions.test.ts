import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  deleteAllSessions,
  deleteSession,
  findSession,
  insertSession,
  touchSession,
} from "../../src/db/sessions";
import { insertSessionRow, randomIdHash, sessionRow } from "../helpers";

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;
const IDLE = HOUR;

describe("insertSession and findSession", () => {
  it("finds an inserted row", async () => {
    const idHash = randomIdHash();
    await insertSession(env.DB, idHash, "passkey", NOW, NOW + 24 * HOUR, IDLE);
    expect(await findSession(env.DB, idHash, NOW, IDLE)).toEqual({
      method: "passkey",
      createdAt: NOW,
      lastUsedAt: NOW,
      expiresAt: NOW + 24 * HOUR,
    });
  });

  it("returns the row 1 ms before the overall timeout and not at it", async () => {
    const idHash = randomIdHash();
    await insertSessionRow(idHash, {
      method: "oidc",
      createdAt: NOW,
      lastUsedAt: NOW,
      expiresAt: NOW + 10,
    });
    expect(await findSession(env.DB, idHash, NOW + 9, IDLE)).not.toBeNull();
    expect(await findSession(env.DB, idHash, NOW + 10, IDLE)).toBeNull();
  });

  it("returns the row 1 ms before the idle timeout and not at it", async () => {
    const idHash = randomIdHash();
    await insertSessionRow(idHash, {
      method: "passkey",
      createdAt: NOW,
      lastUsedAt: NOW,
      expiresAt: NOW + 24 * HOUR,
    });
    expect(
      await findSession(env.DB, idHash, NOW + IDLE - 1, IDLE),
    ).not.toBeNull();
    expect(await findSession(env.DB, idHash, NOW + IDLE, IDLE)).toBeNull();
  });

  it("returns null for an unknown hash", async () => {
    expect(await findSession(env.DB, randomIdHash(), NOW, IDLE)).toBeNull();
  });

  it("deletes rows past either timeout and keeps valid rows", async () => {
    const overall = randomIdHash();
    const idle = randomIdHash();
    const valid = randomIdHash();
    await insertSessionRow(overall, {
      method: "passkey",
      createdAt: NOW - HOUR,
      lastUsedAt: NOW - 1,
      expiresAt: NOW,
    });
    await insertSessionRow(idle, {
      method: "passkey",
      createdAt: NOW - 2 * HOUR,
      lastUsedAt: NOW - IDLE,
      expiresAt: NOW + HOUR,
    });
    await insertSessionRow(valid, {
      method: "passkey",
      createdAt: NOW - 2 * HOUR,
      lastUsedAt: NOW - IDLE + 1,
      expiresAt: NOW + 1,
    });

    await insertSession(
      env.DB,
      randomIdHash(),
      "passkey",
      NOW,
      NOW + 24 * HOUR,
      IDLE,
    );

    expect(await sessionRow(overall)).toBeNull();
    expect(await sessionRow(idle)).toBeNull();
    expect(await sessionRow(valid)).not.toBeNull();
  });
});

describe("touchSession", () => {
  it("advances last_used_at", async () => {
    const idHash = randomIdHash();
    await insertSession(env.DB, idHash, "passkey", NOW, NOW + 24 * HOUR, IDLE);
    await touchSession(env.DB, idHash, NOW + 1000);
    expect(await sessionRow(idHash)).toMatchObject({
      last_used_at: NOW + 1000,
    });
  });

  it("does not move last_used_at back for an earlier time", async () => {
    const idHash = randomIdHash();
    await insertSession(env.DB, idHash, "passkey", NOW, NOW + 24 * HOUR, IDLE);
    await touchSession(env.DB, idHash, NOW + 2000);
    await touchSession(env.DB, idHash, NOW + 1000);
    expect(await sessionRow(idHash)).toMatchObject({
      last_used_at: NOW + 2000,
    });
  });

  it("creates no row for an unknown hash", async () => {
    const idHash = randomIdHash();
    await touchSession(env.DB, idHash, NOW);
    expect(await sessionRow(idHash)).toBeNull();
  });
});

describe("deleteSession", () => {
  it("deletes only the given row", async () => {
    const a = randomIdHash();
    const b = randomIdHash();
    await insertSession(env.DB, a, "passkey", NOW, NOW + 24 * HOUR, IDLE);
    await insertSession(env.DB, b, "passkey", NOW, NOW + 24 * HOUR, IDLE);
    await deleteSession(env.DB, a);
    expect(await sessionRow(a)).toBeNull();
    expect(await sessionRow(b)).not.toBeNull();
  });

  it("does not throw for an unknown hash", async () => {
    await expect(
      deleteSession(env.DB, randomIdHash()),
    ).resolves.toBeUndefined();
  });
});

describe("deleteAllSessions", () => {
  it("deletes every row", async () => {
    await insertSession(
      env.DB,
      randomIdHash(),
      "passkey",
      NOW,
      NOW + 24 * HOUR,
      IDLE,
    );
    await insertSession(
      env.DB,
      randomIdHash(),
      "oidc",
      NOW,
      NOW + 24 * HOUR,
      IDLE,
    );
    await deleteAllSessions(env.DB);
    const row = await env.DB.prepare(
      "SELECT count(*) AS count FROM sessions",
    ).first();
    expect(row).toEqual({ count: 0 });
  });
});
