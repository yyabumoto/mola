import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import app from "../../src/index";
import {
  insertArtifact,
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
    `/artifacts/${randomArtifactId()}/visibility`,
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
