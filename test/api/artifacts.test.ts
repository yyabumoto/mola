import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { generateSessionId, hashSessionId } from "../../src/auth/sessions";
import app from "../../src/index";
import {
  insertArtifact,
  insertSessionRow,
  insertVersion,
  randomArtifactId,
  trashArtifact,
} from "../helpers";
import {
  createSessionCookie,
  errorBody,
  ORIGIN,
  request,
  sameOrigin,
} from "./helpers";

const ARTIFACT_KEYS = [
  "id",
  "title",
  "description",
  "visibility",
  "latestVersion",
  "createdAt",
  "updatedAt",
  "trashedAt",
];
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

interface ArtifactBody {
  id: string;
  title: string;
  description: string | null;
  visibility: string;
  latestVersion: number | null;
  createdAt: string;
  updatedAt: string;
  trashedAt: string | null;
  versions?: { number: number; note: string | null }[];
}

interface ListBody {
  artifacts: ArtifactBody[];
  nextCursor: string | null;
}

let session: string;

beforeAll(async () => {
  session = await createSessionCookie();
});

function json(sessionId = session): Record<string, string> {
  return { ...sameOrigin(sessionId), "Content-Type": "application/json" };
}

function create(body: unknown, headers = json()): Promise<Response> {
  return request("POST", "/artifacts", headers, JSON.stringify(body));
}

function patch(id: string, body: string, headers = json()): Promise<Response> {
  return request("PATCH", `/artifacts/${id}`, headers, body);
}

async function created(body: unknown = { title: "Report" }) {
  const response = await create(body);
  expect(response.status).toBe(201);
  return (await response.json()) as ArtifactBody;
}

async function expectError(
  response: Response,
  status: number,
  code: string,
  field?: string,
): Promise<void> {
  expect(response.status).toBe(status);
  const { error } = await errorBody(response);
  expect(error.code).toBe(code);
  expect(error.field).toBe(field);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
}

async function insertArtifactAt(
  id: string,
  updatedAt: number,
  trashedAt: number | null = null,
): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO artifacts (id, title, created_at, updated_at, trashed_at) VALUES (?1, 'T', ?2, ?2, ?3)",
  )
    .bind(id, updatedAt, trashedAt)
    .run();
}

function putVisibility(
  id: string,
  body: string,
  headers = json(),
  search = "",
): Promise<Response> {
  return request("PUT", `/artifacts/${id}/visibility${search}`, headers, body);
}

async function fetchArtifact(id: string): Promise<ArtifactBody> {
  const response = await request(
    "GET",
    `/artifacts/${id}`,
    sameOrigin(session),
  );
  expect(response.status).toBe(200);
  return (await response.json()) as ArtifactBody;
}

/** Creates a private artifact with version 1. */
async function withVersion(): Promise<ArtifactBody> {
  const { id } = await created();
  await insertVersion(id, 1);
  return fetchArtifact(id);
}

/** Creates a public artifact with version 1. */
async function publicArtifact(): Promise<ArtifactBody> {
  const { id } = await withVersion();
  await env.DB.prepare(
    "UPDATE artifacts SET visibility = 'public' WHERE id = ?1",
  )
    .bind(id)
    .run();
  return fetchArtifact(id);
}

/** Waits so that a later change gets a later updated_at. */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 5));
}

describe("authentication", () => {
  const existing = randomArtifactId();

  beforeAll(async () => {
    await insertArtifact(existing);
  });

  const cases: [string, string][] = [
    ["GET", "/artifacts"],
    ["POST", "/artifacts"],
    ["GET", `/artifacts/${existing}`],
    ["PATCH", `/artifacts/${existing}`],
    ["GET", `/artifacts/${randomArtifactId()}`],
    ["PATCH", `/artifacts/${randomArtifactId()}`],
    ["GET", "/artifacts/not-an-id"],
    ["PATCH", "/artifacts/not-an-id"],
    ["DELETE", `/artifacts/${existing}`],
    ["PUT", "/artifacts"],
    ["PUT", `/artifacts/${existing}/visibility`],
  ];

  it.each(cases)(
    "answers %s %s with 401 without a cookie",
    async (method, path) => {
      const response = await request(method, path, {
        "Sec-Fetch-Site": "same-origin",
        "Content-Type": "application/json",
      });
      await expectError(response, 401, "unauthenticated");
    },
  );

  it.each(cases)(
    "answers %s %s with 401 for a session that is not valid",
    async (method, path) => {
      const response = await request(method, path, {
        Cookie: "__Host-session=not-a-session",
        "Sec-Fetch-Site": "same-origin",
        "Content-Type": "application/json",
      });
      await expectError(response, 401, "unauthenticated");
    },
  );

  it.each(cases)(
    "answers %s %s with 401 for an Authorization header",
    async (method, path) => {
      const response = await request(method, path, {
        ...json(),
        Authorization: "Bearer x",
      });
      await expectError(response, 401, "unauthenticated");
    },
  );
});

describe("origin check", () => {
  it.each([
    ["POST", "/artifacts"],
    ["PATCH", `/artifacts/${randomArtifactId()}`],
  ])(
    "answers %s %s from another site with text/plain with 403",
    async (method, path) => {
      const response = await request(
        method,
        path,
        {
          Cookie: `__Host-session=${session}`,
          "Sec-Fetch-Site": "cross-site",
          "Content-Type": "text/plain",
        },
        '{"title":"A"}',
      );
      await expectError(response, 403, "cross_origin_request");
    },
  );

  it("leaves application/json to the CORS preflight", async () => {
    const response = await create(
      { title: "A" },
      {
        Cookie: `__Host-session=${session}`,
        "Sec-Fetch-Site": "cross-site",
        "Content-Type": "application/json",
      },
    );
    expect(response.status).toBe(201);
  });
});

describe("POST /artifacts", () => {
  it("creates a private artifact and answers 201 with it and its Location", async () => {
    const before = Date.now();
    const response = await create({ title: "Report", description: "Q3" });
    expect(response.status).toBe(201);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = (await response.json()) as ArtifactBody;
    expect(Object.keys(body)).toEqual(ARTIFACT_KEYS);
    expect(body).toMatchObject({
      title: "Report",
      description: "Q3",
      visibility: "private",
      latestVersion: null,
      trashedAt: null,
    });
    expect(body.id).toMatch(/^[0-9a-hjkmnp-tv-z]{20}$/);
    expect(body.createdAt).toMatch(TIME);
    expect(body.updatedAt).toBe(body.createdAt);
    expect(Date.parse(body.createdAt)).toBeGreaterThanOrEqual(before);
    expect(response.headers.get("Location")).toBe(
      `/api/v1/artifacts/${body.id}`,
    );

    const fetched = await request(
      "GET",
      `/artifacts/${body.id}`,
      sameOrigin(session),
    );
    expect(((await fetched.json()) as ArtifactBody).title).toBe("Report");
  });

  it("titles an artifact created without a title Untitled", async () => {
    expect(await created({})).toMatchObject({
      title: "Untitled",
      description: null,
    });
  });

  it("removes leading and trailing whitespace, and stores a blank description as null", async () => {
    expect(
      await created({ title: "  Report  ", description: " \n\t " }),
    ).toMatchObject({ title: "Report", description: null });
  });

  it("accepts application/json with a charset", async () => {
    const response = await create(
      { title: "A" },
      {
        ...sameOrigin(session),
        "Content-Type": "application/json; charset=utf-8",
      },
    );
    expect(response.status).toBe(201);
  });

  it.each([
    ["no Content-Type", {}],
    ["text/plain", { "Content-Type": "text/plain" }],
  ])("answers %s with 415", async (_, headers) => {
    const response = await create(
      { title: "A" },
      { ...sameOrigin(session), ...headers },
    );
    await expectError(response, 415, "unsupported_media_type");
  });

  it.each([
    ["invalid JSON", "{"],
    ["an array", "[]"],
    ["null", "null"],
    ["an empty body", ""],
  ])("answers %s with 400", async (_, body) => {
    const response = await request("POST", "/artifacts", json(), body);
    await expectError(response, 400, "invalid_request");
  });

  it("answers an undefined member with 400 and its name", async () => {
    await expectError(
      await create({ title: "A", descripton: "B" }),
      400,
      "invalid_request",
      "descripton",
    );
  });

  it.each([
    [{ title: null }, "title"],
    [{ title: 1 }, "title"],
    [{ description: 1 }, "description"],
  ])("answers %j with 400 and the field", async (body, field) => {
    await expectError(await create(body), 400, "invalid_request", field);
  });

  it.each([
    [{ title: "  " }, "title"],
    [{ title: "a".repeat(201) }, "title"],
    [{ description: "a\rb" }, "description"],
  ])("answers %j with 422 and the field", async (body, field) => {
    await expectError(await create(body), 422, "invalid_field", field);
  });
});

describe("GET /artifacts", () => {
  async function list(search: string): Promise<Response> {
    return request("GET", `/artifacts${search}`, sameOrigin(session));
  }

  /** Follows nextCursor from the first page and returns every artifact listed. */
  async function listAll(search: string): Promise<ArtifactBody[]> {
    const all: ArtifactBody[] = [];
    let cursor: string | null = null;
    for (;;) {
      const response = await list(
        cursor === null
          ? search
          : `${search}${search === "" ? "?" : "&"}cursor=${cursor}`,
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as ListBody;
      all.push(...body.artifacts);
      if (body.nextCursor === null) {
        return all;
      }
      cursor = body.nextCursor;
    }
  }

  it("returns 50 artifacts by default, and every artifact once by following nextCursor", async () => {
    // Later than every other artifact of this file, and within the years
    // that toISOString writes with four digits.
    const base = 250_000_000_000_000;
    const ids: string[] = [];
    for (let i = 0; i < 55; i++) {
      const id = randomArtifactId();
      ids.push(id);
      await insertArtifactAt(id, base + i);
    }
    const response = await list("");
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const first = (await response.json()) as ListBody;
    expect(first.artifacts).toHaveLength(50);
    expect(first.artifacts.map((a) => a.id)).toEqual(
      [...ids].reverse().slice(0, 50),
    );
    expect(Object.keys(first.artifacts[0])).toEqual(ARTIFACT_KEYS);
    expect(first.nextCursor).not.toBeNull();

    const all = await listAll("?limit=7");
    const listed = all.map((a) => a.id);
    expect(new Set(listed).size).toBe(listed.length);
    expect(listed.slice(0, 55)).toEqual([...ids].reverse());
  });

  it("returns nextCursor: null on the last page", async () => {
    const response = await list("?trashed=true&limit=100");
    const body = (await response.json()) as ListBody;
    expect(body.artifacts.length).toBeLessThan(100);
    expect(body.nextCursor).toBeNull();
  });

  it("lists only artifacts in the trash with trashed=true, and artifacts without versions with latestVersion: null", async () => {
    const trashed = randomArtifactId();
    const active = randomArtifactId();
    await insertArtifactAt(trashed, Date.now(), 250_000_000_000_000);
    await insertArtifactAt(active, Date.now());
    await insertVersion(active, 2);

    const inTrash = await listAll("?trashed=true");
    expect(inTrash[0]).toMatchObject({ id: trashed, latestVersion: null });
    expect(inTrash[0].trashedAt).toMatch(TIME);
    expect(inTrash.map((a) => a.id)).not.toContain(active);

    const outside = await listAll("?trashed=false");
    expect(outside.map((a) => a.id)).not.toContain(trashed);
    expect(outside.find((a) => a.id === active)?.latestVersion).toBe(2);
  });

  it.each([
    ["?limit=0", "limit"],
    ["?limit=101", "limit"],
    ["?limit=abc", "limit"],
    ["?trashed=yes", "trashed"],
    ["?sort=title", "sort"],
    ["?limit=1&limit=2", "limit"],
    ["?cursor=not-a-cursor", "cursor"],
  ])("answers %s with 400 and the field", async (search, field) => {
    await expectError(await list(search), 400, "invalid_request", field);
  });

  it("answers a cursor of the other trashed value with 400", async () => {
    await insertArtifactAt(randomArtifactId(), 1, 1);
    await insertArtifactAt(randomArtifactId(), 1, 2);
    const response = await list("?trashed=true&limit=1");
    const { nextCursor } = (await response.json()) as ListBody;
    expect(nextCursor).not.toBeNull();
    await expectError(
      await list(`?trashed=false&cursor=${nextCursor}`),
      400,
      "invalid_request",
      "cursor",
    );
  });
});

describe("GET /artifacts/<id>", () => {
  it("returns the artifact with its versions, highest number first", async () => {
    const { id } = await created();
    await insertVersion(id, 1);
    await insertVersion(id, 3);
    const response = await request(
      "GET",
      `/artifacts/${id}`,
      sameOrigin(session),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = (await response.json()) as ArtifactBody;
    expect(Object.keys(body)).toEqual([...ARTIFACT_KEYS, "versions"]);
    expect(body.latestVersion).toBe(3);
    expect(body.versions).toEqual([
      {
        number: 3,
        note: null,
        createdAt: expect.stringMatching(TIME),
        updatedAt: expect.stringMatching(TIME),
      },
      {
        number: 1,
        note: null,
        createdAt: expect.stringMatching(TIME),
        updatedAt: expect.stringMatching(TIME),
      },
    ]);
  });

  it("returns an artifact in the trash with trashedAt", async () => {
    const { id } = await created();
    await trashArtifact(id);
    const response = await request(
      "GET",
      `/artifacts/${id}`,
      sameOrigin(session),
    );
    expect(response.status).toBe(200);
    expect(((await response.json()) as ArtifactBody).trashedAt).toMatch(TIME);
  });

  it.each([
    ["a missing artifact", randomArtifactId()],
    ["a malformed ID", "XFHYRMWFPPN8YH83SVPG"],
    ["a short ID", "abc"],
  ])("answers %s with 404", async (_, id) => {
    await expectError(
      await request("GET", `/artifacts/${id}`, sameOrigin(session)),
      404,
      "not_found",
    );
  });
});

describe("PATCH /artifacts/<id>", () => {
  it("answers 200 with the updated artifact and advances updatedAt", async () => {
    const artifact = await created({ title: "Report", description: "Q3" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const response = await patch(artifact.id, '{"title":" Final "}');
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = (await response.json()) as ArtifactBody;
    expect(body).toMatchObject({ title: "Final", description: "Q3" });
    expect(Date.parse(body.updatedAt)).toBeGreaterThan(
      Date.parse(artifact.updatedAt),
    );
  });

  it("keeps updatedAt when no value changes", async () => {
    const artifact = await created({ title: "Report" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const response = await patch(
      artifact.id,
      '{"title":"Report","description":null}',
    );
    expect(response.status).toBe(200);
    expect(((await response.json()) as ArtifactBody).updatedAt).toBe(
      artifact.updatedAt,
    );
  });

  it("removes the description with null", async () => {
    const artifact = await created({ title: "Report", description: "Q3" });
    const response = await patch(artifact.id, '{"description":null}');
    expect(((await response.json()) as ArtifactBody).description).toBeNull();
  });

  it("answers an empty object with 400 without a field", async () => {
    const { id } = await created();
    await expectError(await patch(id, "{}"), 400, "invalid_request");
  });

  it("answers title: null with 400", async () => {
    const { id } = await created();
    await expectError(
      await patch(id, '{"title":null}'),
      400,
      "invalid_request",
      "title",
    );
  });

  it("answers an artifact in the trash with 409 artifact_trashed", async () => {
    const { id } = await created();
    await trashArtifact(id);
    await expectError(
      await patch(id, '{"title":"A"}'),
      409,
      "artifact_trashed",
    );
  });

  it("answers a missing artifact and a malformed ID with 404", async () => {
    await expectError(
      await patch(randomArtifactId(), '{"title":"A"}'),
      404,
      "not_found",
    );
    await expectError(await patch("not-an-id", "{"), 404, "not_found");
  });

  it("checks the body before whether the artifact exists", async () => {
    await expectError(
      await patch(randomArtifactId(), "{"),
      400,
      "invalid_request",
    );
    await expectError(
      await patch(randomArtifactId(), '{"title":"A"}', sameOrigin(session)),
      415,
      "unsupported_media_type",
    );
  });
});

describe("passkey only", () => {
  const CLEAR_COOKIE =
    "__Host-session=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict";
  let oidc: string;

  beforeAll(async () => {
    oidc = await createSessionCookie("oidc");
  });

  it.each([
    ["overall", { lastUsedAt: -60 * 1000, expiresAt: 0 }],
    ["idle", { lastUsedAt: -60 * 60 * 1000, expiresAt: 60 * 60 * 1000 }],
  ])(
    "answers a session past its %s timeout with 401 and clears the cookie",
    async (_, offsets) => {
      const { id } = await withVersion();
      const sessionId = generateSessionId();
      const now = Date.now();
      await insertSessionRow(await hashSessionId(sessionId), {
        method: "passkey",
        createdAt: now - 2 * 60 * 60 * 1000,
        lastUsedAt: now + offsets.lastUsedAt,
        expiresAt: now + offsets.expiresAt,
      });
      const response = await putVisibility(
        id,
        '{"visibility":"public"}',
        json(sessionId),
      );
      await expectError(response, 401, "unauthenticated");
      expect(response.headers.get("Set-Cookie")).toBe(CLEAR_COOKIE);
    },
  );

  it("answers a passkey session with an Authorization header with 401 and leaves the artifact unchanged", async () => {
    const artifact = await withVersion();
    const response = await putVisibility(
      artifact.id,
      '{"visibility":"public"}',
      { ...json(), Authorization: "Bearer x" },
    );
    await expectError(response, 401, "unauthenticated");
    expect(await fetchArtifact(artifact.id)).toEqual(artifact);
  });

  it("answers a session started with OIDC with 403 passkey_required and leaves the artifact unchanged", async () => {
    const artifact = await withVersion();
    const response = await putVisibility(
      artifact.id,
      '{"visibility":"public"}',
      json(oidc),
    );
    await expectError(response, 403, "passkey_required");
    expect(await fetchArtifact(artifact.id)).toEqual(artifact);
  });

  it("answers a passkey session with 200 for the same request", async () => {
    const { id } = await withVersion();
    const response = await putVisibility(id, '{"visibility":"public"}');
    expect(response.status).toBe(200);
  });

  it.each([
    ["a malformed ID", "not-an-id"],
    ["a missing artifact", randomArtifactId()],
  ])("answers a session started with OIDC with 403 for %s", async (_, id) => {
    await expectError(
      await putVisibility(id, '{"visibility":"public"}', json(oidc)),
      403,
      "passkey_required",
    );
  });

  it("answers a session started with OIDC with 403 before the query and the body are read", async () => {
    const { id } = await withVersion();
    await expectError(
      await putVisibility(id, '{"visibility":"public"}', sameOrigin(oidc)),
      403,
      "passkey_required",
    );
    await expectError(
      await putVisibility(id, "{", json(oidc)),
      403,
      "passkey_required",
    );
    await expectError(
      await putVisibility(id, '{"visibility":"public"}', json(oidc), "?x=1"),
      403,
      "passkey_required",
    );
  });

  it.each([
    ["OIDC", () => oidc],
    ["passkey", () => session],
  ])(
    "answers a %s session from another site with text/plain with 403 cross_origin_request",
    async (_, sessionId) => {
      const artifact = await withVersion();
      const response = await putVisibility(
        artifact.id,
        '{"visibility":"public"}',
        {
          Cookie: `__Host-session=${sessionId()}`,
          "Sec-Fetch-Site": "cross-site",
          "Content-Type": "text/plain",
        },
      );
      await expectError(response, 403, "cross_origin_request");
      expect(await fetchArtifact(artifact.id)).toEqual(artifact);
    },
  );

  it.each(["GET", "POST", "DELETE"])(
    "answers %s /artifacts/<id>/visibility from a session started with OIDC with 405 and Allow: PUT",
    async (method) => {
      const { id } = await withVersion();
      const response = await request(
        method,
        `/artifacts/${id}/visibility`,
        json(oidc),
      );
      expect(response.headers.get("Allow")).toBe("PUT");
      await expectError(response, 405, "method_not_allowed");
    },
  );

  it("lets a session started with OIDC create, read and update an artifact", async () => {
    const response = await create({ title: "Report" }, json(oidc));
    expect(response.status).toBe(201);
    const { id } = (await response.json()) as ArtifactBody;
    expect(
      (await request("GET", `/artifacts/${id}`, sameOrigin(oidc))).status,
    ).toBe(200);
    expect((await patch(id, '{"title":"Final"}', json(oidc))).status).toBe(200);
  });
});

describe("PUT /artifacts/<id>/visibility", () => {
  it("makes a private artifact with versions public and advances updatedAt", async () => {
    const artifact = await withVersion();
    await tick();
    const response = await putVisibility(
      artifact.id,
      '{"visibility":"public"}',
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = (await response.json()) as ArtifactBody;
    expect(Object.keys(body)).toEqual(ARTIFACT_KEYS);
    expect(body).toMatchObject({
      id: artifact.id,
      visibility: "public",
      latestVersion: 1,
    });
    expect(Date.parse(body.updatedAt)).toBeGreaterThan(
      Date.parse(artifact.updatedAt),
    );
    const { versions: _, ...fetched } = await fetchArtifact(artifact.id);
    expect(fetched).toEqual(body);
  });

  it("makes a public artifact private and advances updatedAt", async () => {
    const artifact = await publicArtifact();
    await tick();
    const response = await putVisibility(
      artifact.id,
      '{"visibility":"private"}',
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as ArtifactBody;
    expect(body.visibility).toBe("private");
    expect(Date.parse(body.updatedAt)).toBeGreaterThan(
      Date.parse(artifact.updatedAt),
    );
  });

  it.each([
    ["public", publicArtifact],
    ["private", withVersion],
  ])(
    "answers 200 and keeps updatedAt when the artifact is already %s",
    async (visibility, make) => {
      const artifact = await make();
      await tick();
      const response = await putVisibility(
        artifact.id,
        JSON.stringify({ visibility }),
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as ArtifactBody;
      expect(body.visibility).toBe(visibility);
      expect(body.updatedAt).toBe(artifact.updatedAt);
    },
  );

  it("answers 409 no_versions for an artifact without versions made public, and 200 when it is made private", async () => {
    const artifact = await created();
    await expectError(
      await putVisibility(artifact.id, '{"visibility":"public"}'),
      409,
      "no_versions",
    );
    expect((await fetchArtifact(artifact.id)).visibility).toBe("private");
    expect(
      (await putVisibility(artifact.id, '{"visibility":"private"}')).status,
    ).toBe(200);
  });

  it.each([
    ["a missing artifact made public", randomArtifactId(), "public"],
    ["a missing artifact made private", randomArtifactId(), "private"],
    ["a malformed ID", "not-an-id", "public"],
  ])("answers %s with 404", async (_, id, visibility) => {
    await expectError(
      await putVisibility(id, JSON.stringify({ visibility })),
      404,
      "not_found",
    );
  });

  it("answers 409 artifact_trashed for an artifact in the trash made public, and makes a public one in the trash private", async () => {
    const { id } = await withVersion();
    await trashArtifact(id);
    await expectError(
      await putVisibility(id, '{"visibility":"public"}'),
      409,
      "artifact_trashed",
    );
    expect((await fetchArtifact(id)).visibility).toBe("private");

    const trashed = await publicArtifact();
    await trashArtifact(trashed.id);
    const before = await fetchArtifact(trashed.id);
    const response = await putVisibility(
      trashed.id,
      '{"visibility":"private"}',
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as ArtifactBody;
    expect(body.visibility).toBe("private");
    expect(body.trashedAt).toBe(before.trashedAt);
  });

  it("answers 409 artifact_trashed for an artifact in the trash without versions made public", async () => {
    const { id } = await created();
    await trashArtifact(id);
    await expectError(
      await putVisibility(id, '{"visibility":"public"}'),
      409,
      "artifact_trashed",
    );
  });

  it.each([
    ["{}", "visibility"],
    ['{"visibility":null}', "visibility"],
    ['{"visibility":true}', "visibility"],
    ['{"visibility":1}', "visibility"],
    ['{"visibility":"Public"}', "visibility"],
    ['{"visibility":"unlisted"}', "visibility"],
    ['{"visibility":"public","title":"A"}', "title"],
  ])("answers %s with 400 and the field", async (body, field) => {
    const { id } = await withVersion();
    await expectError(
      await putVisibility(id, body),
      400,
      "invalid_request",
      field,
    );
  });

  it.each([
    ["no Content-Type", {}],
    ["text/plain", { "Content-Type": "text/plain" }],
  ])("answers %s with 415", async (_, headers) => {
    const { id } = await withVersion();
    await expectError(
      await putVisibility(id, '{"visibility":"public"}', {
        ...sameOrigin(session),
        ...headers,
      }),
      415,
      "unsupported_media_type",
    );
  });

  it.each([
    ["invalid JSON", "{"],
    ["an array", "[]"],
  ])("answers %s with 400", async (_, body) => {
    const { id } = await withVersion();
    await expectError(await putVisibility(id, body), 400, "invalid_request");
  });

  it("checks the ID's format, then the query, then the body, before whether the artifact exists", async () => {
    await expectError(
      await putVisibility(
        "not-an-id",
        '{"visibility":"public"}',
        json(),
        "?x=1",
      ),
      404,
      "not_found",
    );
    await expectError(
      await putVisibility(randomArtifactId(), "{", json(), "?x=1"),
      400,
      "invalid_request",
      "x",
    );
    await expectError(
      await putVisibility(randomArtifactId(), "{"),
      400,
      "invalid_request",
    );
  });

  it("moves the artifact to the top of the list only when the value changes", async () => {
    /** The order of the IDs in GET /artifacts. */
    async function order(ids: string[]): Promise<string[]> {
      const listed: string[] = [];
      let cursor: string | null = null;
      for (;;) {
        const response = await request(
          "GET",
          `/artifacts?limit=100${cursor === null ? "" : `&cursor=${cursor}`}`,
          sameOrigin(session),
        );
        const body = (await response.json()) as ListBody;
        listed.push(
          ...body.artifacts.map((a) => a.id).filter((id) => ids.includes(id)),
        );
        if (body.nextCursor === null) {
          return listed;
        }
        cursor = body.nextCursor;
      }
    }

    const older = await withVersion();
    await tick();
    const newer = await withVersion();
    await tick();
    const ids = [older.id, newer.id];
    expect(await order(ids)).toEqual([newer.id, older.id]);

    await putVisibility(older.id, '{"visibility":"private"}');
    expect(await order(ids)).toEqual([newer.id, older.id]);

    await putVisibility(older.id, '{"visibility":"public"}');
    expect(await order(ids)).toEqual([older.id, newer.id]);
  });

  it("still answers visibility in PATCH /artifacts/<id> with 400", async () => {
    const { id } = await withVersion();
    await expectError(
      await patch(id, '{"visibility":"public"}'),
      400,
      "invalid_request",
      "visibility",
    );
  });
});

describe("query parameters not defined for the endpoint", () => {
  it("answers POST /artifacts?x=1 with 400", async () => {
    const response = await request(
      "POST",
      "/artifacts?x=1",
      json(),
      '{"title":"Query"}',
    );
    await expectError(response, 400, "invalid_request", "x");
  });

  it("answers GET /artifacts/<id>?x=1 with 400 for an artifact that exists", async () => {
    const { id } = await created();
    await expectError(
      await request("GET", `/artifacts/${id}?x=1`, sameOrigin(session)),
      400,
      "invalid_request",
      "x",
    );
  });

  it("answers PATCH /artifacts/<id>?x=1 with 400 and leaves the artifact unchanged", async () => {
    const { id } = await created({ title: "Report" });
    await expectError(
      await patch(`${id}?x=1`, '{"title":"Final"}'),
      400,
      "invalid_request",
      "x",
    );
    const fetched = await request(
      "GET",
      `/artifacts/${id}`,
      sameOrigin(session),
    );
    expect(((await fetched.json()) as ArtifactBody).title).toBe("Report");
  });

  it("checks the query before whether the artifact exists, and after the ID's format", async () => {
    await expectError(
      await request(
        "GET",
        `/artifacts/${randomArtifactId()}?x=1`,
        sameOrigin(session),
      ),
      400,
      "invalid_request",
      "x",
    );
    await expectError(
      await patch(`${randomArtifactId()}?x=1`, '{"title":"A"}'),
      400,
      "invalid_request",
      "x",
    );
    await expectError(
      await patch("not-an-id?x=1", '{"title":"A"}'),
      404,
      "not_found",
    );
  });

  it("checks the query before the body", async () => {
    const { id } = await created();
    await expectError(
      await patch(`${id}?x=1`, "{"),
      400,
      "invalid_request",
      "x",
    );
    await expectError(
      await request("POST", "/artifacts?x=1", sameOrigin(session), "{"),
      400,
      "invalid_request",
      "x",
    );
  });
});

describe("methods and paths", () => {
  it.each([
    ["DELETE", `/artifacts/${randomArtifactId()}`, "GET, HEAD, PATCH"],
    ["DELETE", "/artifacts/not-an-id", "GET, HEAD, PATCH"],
    ["POST", `/artifacts/${randomArtifactId()}`, "GET, HEAD, PATCH"],
    ["OPTIONS", `/artifacts/${randomArtifactId()}`, "GET, HEAD, PATCH"],
    ["PUT", "/artifacts", "GET, HEAD, POST"],
    ["DELETE", "/artifacts", "GET, HEAD, POST"],
    ["GET", `/artifacts/${randomArtifactId()}/visibility`, "PUT"],
  ])("answers %s %s with 405 and Allow: %s", async (method, path, allow) => {
    const response = await request(method, path, sameOrigin(session));
    expect(response.headers.get("Allow")).toBe(allow);
    await expectError(response, 405, "method_not_allowed");
  });

  it("answers HEAD with the status of GET and no body", async () => {
    const { id } = await created();
    const response = await request(
      "HEAD",
      `/artifacts/${id}`,
      sameOrigin(session),
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
  });

  it.each([
    `/artifacts/${randomArtifactId()}/`,
    `/artifacts/${randomArtifactId()}/restore`,
  ])("answers %s with 404 not_found", async (path) => {
    await expectError(
      await request("GET", path, sameOrigin(session)),
      404,
      "not_found",
    );
  });

  it("answers 401 before 405 and 404", async () => {
    const headers = { "Sec-Fetch-Site": "same-origin" };
    await expectError(
      await request("DELETE", `/artifacts/${randomArtifactId()}`, headers),
      401,
      "unauthenticated",
    );
    await expectError(
      await request(
        "GET",
        `/artifacts/${randomArtifactId()}/visibility`,
        headers,
      ),
      401,
      "unauthenticated",
    );
  });
});

describe("CORS", () => {
  it.each([
    ["GET", "/artifacts", undefined],
    ["POST", "/artifacts", '{"title":"A"}'],
  ])(
    "answers %s %s without Access-Control-Allow-* headers",
    async (method, path, body) => {
      const response = await request(method, path, json(), body);
      expect(response.ok).toBe(true);
      const allowHeaders = [...response.headers.keys()].filter((name) =>
        name.startsWith("access-control-allow-"),
      );
      expect(allowHeaders).toEqual([]);
    },
  );

  it("answers PUT /artifacts/<id>/visibility from another site with application/json with 200 and without Access-Control-Allow-* headers", async () => {
    const { id } = await withVersion();
    const response = await putVisibility(id, '{"visibility":"public"}', {
      Cookie: `__Host-session=${session}`,
      "Sec-Fetch-Site": "cross-site",
      "Content-Type": "application/json",
    });
    expect(response.status).toBe(200);
    const allowHeaders = [...response.headers.keys()].filter((name) =>
      name.startsWith("access-control-allow-"),
    );
    expect(allowHeaders).toEqual([]);
  });
});

describe("failures", () => {
  it("answers 500 internal_error and logs the error when D1 throws", async () => {
    const error = new Error("D1 is unavailable.");
    const db = new Proxy(env.DB, {
      get(target, property, receiver) {
        if (property === "batch") {
          return () => Promise.reject(error);
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    try {
      const response = await app.request(
        `${ORIGIN}/api/v1/artifacts/${randomArtifactId()}`,
        { headers: sameOrigin(session) },
        { ...env, DB: db },
      );
      await expectError(response, 500, "internal_error");
      expect(consoleError).toHaveBeenCalledWith(error);
    } finally {
      consoleError.mockRestore();
    }
  });
});
