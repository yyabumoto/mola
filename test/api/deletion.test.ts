import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { generateSessionId, hashSessionId } from "../../src/auth/sessions";
import {
  registerPendingVersion,
  startVersion,
  uploadVersionFile,
} from "../../src/services/versions";
import { insertArtifact, insertSessionRow, randomArtifactId } from "../helpers";
import {
  createSessionCookie,
  errorBody,
  ORIGIN,
  request,
  sameOrigin,
} from "./helpers";

const CLEAR_COOKIE =
  "__Host-session=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict";

let passkey: string;
let oidc: string;

beforeAll(async () => {
  passkey = await createSessionCookie("passkey");
  oidc = await createSessionCookie("oidc");
});

interface ArtifactBody {
  id: string;
  latestVersion: number | null;
  updatedAt: string;
  versions: { number: number }[];
}

async function expectError(
  response: Response,
  status: number,
  code: string,
): Promise<void> {
  expect(response.status).toBe(status);
  expect((await errorBody(response)).error.code).toBe(code);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
}

function bytes(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer as ArrayBuffer;
}

/** Starts a version, uploads its index.html and returns its number. */
async function startWithFile(id: string): Promise<number> {
  const started = await startVersion(env.DB, env.BUCKET, id, Date.now());
  if (!started.ok) {
    throw new Error("start failed");
  }
  const { number } = started.pending;
  const text = `<p>${number}</p>`;
  await uploadVersionFile(
    env.DB,
    env.BUCKET,
    id,
    number,
    "index.html",
    text.length,
    async () => bytes(text),
    Date.now(),
  );
  return number;
}

/** An artifact with count registered versions, numbered from 1. */
async function artifactWithVersions(count: number): Promise<string> {
  const id = randomArtifactId();
  await insertArtifact(id);
  for (let i = 0; i < count; i++) {
    const number = await startWithFile(id);
    const registered = await registerPendingVersion(
      env.DB,
      env.BUCKET,
      id,
      number,
      null,
      Date.now(),
    );
    if (!registered.ok) {
      throw new Error("registration failed");
    }
  }
  return id;
}

function deleteArtifactRequest(
  id: string,
  headers: Record<string, string> = sameOrigin(passkey),
  search = "",
): Promise<Response> {
  return request("DELETE", `/artifacts/${id}${search}`, headers);
}

function deleteVersionRequest(
  id: string,
  number: number | string,
  headers: Record<string, string> = sameOrigin(passkey),
  search = "",
): Promise<Response> {
  return request(
    "DELETE",
    `/artifacts/${id}/versions/${number}${search}`,
    headers,
  );
}

async function fetchArtifact(id: string): Promise<Response> {
  return request("GET", `/artifacts/${id}`, sameOrigin(passkey));
}

async function keysOf(id: string): Promise<string[]> {
  const { objects } = await env.BUCKET.list({ prefix: `${id}/` });
  return objects.map((object) => object.key);
}

/** The artifact as the API returns it and its objects in R2. */
async function snapshot(id: string): Promise<unknown> {
  const response = await fetchArtifact(id);
  return {
    status: response.status,
    body: await response.text(),
    keys: await keysOf(id),
  };
}

/** Waits so that a later change gets a later updated_at. */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 5));
}

describe("DELETE /artifacts/<id>/versions/<n>", () => {
  it("answers 204 without a body, and removes the version from the artifact and its files from R2", async () => {
    const id = await artifactWithVersions(2);
    const before = (await (await fetchArtifact(id)).json()) as ArtifactBody;
    await tick();
    const response = await deleteVersionRequest(id, 1);
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const after = (await (await fetchArtifact(id)).json()) as ArtifactBody;
    expect(after.versions.map((v) => v.number)).toEqual([2]);
    expect(after.latestVersion).toBe(2);
    expect(Date.parse(after.updatedAt)).toBeGreaterThan(
      Date.parse(before.updatedAt),
    );
    expect(await keysOf(id)).toEqual([
      `${id}/1`,
      `${id}/2`,
      `${id}/2/index.html`,
    ]);
  });

  it("makes the next highest version the latest, and the next start does not use the deleted number", async () => {
    const id = await artifactWithVersions(3);
    expect((await deleteVersionRequest(id, 3)).status).toBe(204);
    const body = (await (await fetchArtifact(id)).json()) as ArtifactBody;
    expect(body.latestVersion).toBe(2);
    const started = await request(
      "POST",
      `/artifacts/${id}/pending-versions`,
      sameOrigin(passkey),
    );
    expect(((await started.json()) as { number: number }).number).toBe(4);
  });

  it("answers the only registered version with 409 last_version and keeps its files", async () => {
    const id = await artifactWithVersions(1);
    await startWithFile(id);
    const before = await snapshot(id);
    await expectError(await deleteVersionRequest(id, 1), 409, "last_version");
    expect(await snapshot(id)).toEqual(before);
  });

  it("answers 404 for a missing artifact, a malformed ID, a pending version, a number never used and a malformed number", async () => {
    const id = await artifactWithVersions(2);
    const pending = await startWithFile(id);
    const before = await snapshot(id);
    for (const [artifactId, number] of [
      [randomArtifactId(), 1],
      ["not-an-id", 1],
      [id, pending],
      [id, 99],
      [id, "01"],
      [id, "0"],
    ] as const) {
      await expectError(
        await deleteVersionRequest(artifactId, number),
        404,
        "not_found",
      );
    }
    expect(await snapshot(id)).toEqual(before);
  });

  it("answers the same deletion sent again with 404", async () => {
    const id = await artifactWithVersions(2);
    expect((await deleteVersionRequest(id, 2)).status).toBe(204);
    await expectError(await deleteVersionRequest(id, 2), 404, "not_found");
  });

  it("answers a query parameter with 400 and deletes nothing", async () => {
    const id = await artifactWithVersions(2);
    const before = await snapshot(id);
    await expectError(
      await deleteVersionRequest(id, 2, sameOrigin(passkey), "?x=1"),
      400,
      "invalid_request",
    );
    expect(await snapshot(id)).toEqual(before);
  });

  it("answers a note update and a registration sent again for the deleted version with 404", async () => {
    const id = await artifactWithVersions(2);
    expect((await deleteVersionRequest(id, 2)).status).toBe(204);
    const headers = {
      ...sameOrigin(passkey),
      "Content-Type": "application/json",
    };
    await expectError(
      await request(
        "PATCH",
        `/artifacts/${id}/versions/2`,
        headers,
        '{"note":"x"}',
      ),
      404,
      "not_found",
    );
    await expectError(
      await request(
        "POST",
        `/artifacts/${id}/versions`,
        headers,
        '{"number":2}',
      ),
      404,
      "not_found",
    );
  });
});

describe("DELETE /artifacts/<id>", () => {
  it("answers 204 without a body, and the artifact is then absent from the API and R2", async () => {
    const id = await artifactWithVersions(2);
    await startWithFile(id);
    const response = await deleteArtifactRequest(id);
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    expect(response.headers.get("Cache-Control")).toBe("no-store");

    await expectError(await fetchArtifact(id), 404, "not_found");
    const json = { ...sameOrigin(passkey), "Content-Type": "application/json" };
    await expectError(
      await request("PATCH", `/artifacts/${id}`, json, '{"title":"A"}'),
      404,
      "not_found",
    );
    await expectError(
      await request(
        "POST",
        `/artifacts/${id}/pending-versions`,
        sameOrigin(passkey),
      ),
      404,
      "not_found",
    );
    const list = await request(
      "GET",
      "/artifacts?limit=100",
      sameOrigin(passkey),
    );
    const listed = (await list.json()) as { artifacts: { id: string }[] };
    expect(listed.artifacts.map((a) => a.id)).not.toContain(id);
    expect(await keysOf(id)).toEqual([]);
  });

  it("answers a missing artifact and a malformed ID with 404", async () => {
    await expectError(
      await deleteArtifactRequest(randomArtifactId()),
      404,
      "not_found",
    );
    await expectError(
      await deleteArtifactRequest("not-an-id"),
      404,
      "not_found",
    );
  });

  it("answers a query parameter with 400 and deletes nothing", async () => {
    const id = await artifactWithVersions(1);
    const before = await snapshot(id);
    await expectError(
      await deleteArtifactRequest(id, sameOrigin(passkey), "?x=1"),
      400,
      "invalid_request",
    );
    expect(await snapshot(id)).toEqual(before);
  });
});

describe("access to the deletion endpoints", () => {
  const endpoints: [string, (id: string) => string][] = [
    ["DELETE /artifacts/<id>", (id) => `/artifacts/${id}`],
    [
      "DELETE /artifacts/<id>/versions/<n>",
      (id) => `/artifacts/${id}/versions/1`,
    ],
  ];

  /** An artifact with versions 1 and 2, so either endpoint would succeed for a passkey session. */
  async function target(): Promise<{ id: string; before: unknown }> {
    const id = await artifactWithVersions(2);
    return { id, before: await snapshot(id) };
  }

  describe.each(endpoints)("%s", (_, path) => {
    it("answers no cookie, a cookie that is not a session and an expired session with 401, deleting nothing", async () => {
      const { id, before } = await target();
      await expectError(
        await request("DELETE", path(id), { "Sec-Fetch-Site": "same-origin" }),
        401,
        "unauthenticated",
      );
      const invalid = await request("DELETE", path(id), {
        Cookie: "__Host-session=not-a-session",
        "Sec-Fetch-Site": "same-origin",
      });
      await expectError(invalid, 401, "unauthenticated");
      expect(invalid.headers.get("Set-Cookie")).toBe(CLEAR_COOKIE);

      const expired = generateSessionId();
      const now = Date.now();
      await insertSessionRow(await hashSessionId(expired), {
        method: "passkey",
        createdAt: now - 2 * 24 * 60 * 60 * 1000,
        lastUsedAt: now - 60 * 1000,
        expiresAt: now - 1,
      });
      const response = await request("DELETE", path(id), sameOrigin(expired));
      await expectError(response, 401, "unauthenticated");
      expect(response.headers.get("Set-Cookie")).toBe(CLEAR_COOKIE);
      expect(await snapshot(id)).toEqual(before);
    });

    it("answers an Authorization header with 401, also with a passkey session, deleting nothing", async () => {
      const { id, before } = await target();
      await expectError(
        await request("DELETE", path(id), {
          ...sameOrigin(passkey),
          Authorization: "Bearer x",
        }),
        401,
        "unauthenticated",
      );
      expect(await snapshot(id)).toEqual(before);
    });

    it("answers a session started with OIDC with 403 passkey_required, deleting nothing", async () => {
      const { id, before } = await target();
      await expectError(
        await request("DELETE", path(id), sameOrigin(oidc)),
        403,
        "passkey_required",
      );
      expect(await snapshot(id)).toEqual(before);
    });

    it("answers a session started with OIDC with 403 before the query is read", async () => {
      const { id, before } = await target();
      await expectError(
        await request("DELETE", `${path(id)}?x=1`, sameOrigin(oidc)),
        403,
        "passkey_required",
      );
      expect(await snapshot(id)).toEqual(before);
    });

    it.each([
      ["OIDC", () => oidc],
      ["passkey", () => passkey],
    ])(
      "answers a %s session from another site without Origin and Content-Type with 403 cross_origin_request, deleting nothing",
      async (_, sessionId) => {
        const { id, before } = await target();
        await expectError(
          await request("DELETE", path(id), {
            Cookie: `__Host-session=${sessionId()}`,
            "Sec-Fetch-Site": "cross-site",
          }),
          403,
          "cross_origin_request",
        );
        expect(await snapshot(id)).toEqual(before);
      },
    );

    it("accepts a passkey session whose request has the registry's Origin and no Sec-Fetch-Site", async () => {
      const { id } = await target();
      const response = await request("DELETE", path(id), {
        Cookie: `__Host-session=${passkey}`,
        Origin: ORIGIN,
      });
      expect(response.status).toBe(204);
    });
  });

  it.each([
    ["a missing artifact", `/artifacts/${randomArtifactId()}`],
    ["a malformed ID", "/artifacts/not-an-id"],
    [
      "a version of a missing artifact",
      `/artifacts/${randomArtifactId()}/versions/1`,
    ],
    ["a version of a malformed ID", "/artifacts/not-an-id/versions/1"],
    ["a malformed number", `/artifacts/${randomArtifactId()}/versions/01`],
  ])(
    "answers a session started with OIDC with 403, not 404, for %s",
    async (_, path) => {
      await expectError(
        await request("DELETE", path, sameOrigin(oidc)),
        403,
        "passkey_required",
      );
    },
  );

  it("answers a session started with OIDC with 403, not 404, for a version number never used", async () => {
    const id = await artifactWithVersions(1);
    await expectError(
      await deleteVersionRequest(id, 99, sameOrigin(oidc)),
      403,
      "passkey_required",
    );
  });

  it.each([
    ["PUT", (id: string) => `/artifacts/${id}`, "GET, HEAD, PATCH, DELETE"],
    ["POST", (id: string) => `/artifacts/${id}`, "GET, HEAD, PATCH, DELETE"],
    ["GET", (id: string) => `/artifacts/${id}/versions/1`, "PATCH, DELETE"],
    ["POST", (id: string) => `/artifacts/${id}/versions/1`, "PATCH, DELETE"],
  ])(
    "answers %s from a session started with OIDC with 405 and Allow: %s, before the access class",
    async (method, path, allow) => {
      const id = await artifactWithVersions(2);
      const before = await snapshot(id);
      const response = await request(method, path(id), sameOrigin(oidc));
      expect(response.headers.get("Allow")).toBe(allow);
      await expectError(response, 405, "method_not_allowed");
      expect(await snapshot(id)).toEqual(before);
    },
  );

  it("lets a session started with OIDC read and update the artifact and a version note", async () => {
    const id = await artifactWithVersions(1);
    const json = { ...sameOrigin(oidc), "Content-Type": "application/json" };
    expect(
      (await request("GET", `/artifacts/${id}`, sameOrigin(oidc))).status,
    ).toBe(200);
    expect(
      (await request("PATCH", `/artifacts/${id}`, json, '{"title":"A"}'))
        .status,
    ).toBe(200);
    expect(
      (
        await request(
          "PATCH",
          `/artifacts/${id}/versions/1`,
          json,
          '{"note":"n"}',
        )
      ).status,
    ).toBe(200);
  });
});
