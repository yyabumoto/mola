import { type Context, Hono } from "hono";
import { describe, expect, it } from "vitest";
import { ApiError } from "../../src/api/errors";
import {
  artifactIdParam,
  downloadFilePath,
  encodeCursor,
  parseFilePath,
  parsePagination,
  parseQuery,
  pathQueryParam,
  parseTextField,
  readJsonObject,
  rejectUnknownMembers,
  versionNumberParam,
} from "../../src/api/requests";

interface Outcome {
  status: number;
  code?: string;
  field?: string;
  value?: unknown;
}

/** Runs fn in a request to path and returns its value or the ApiError it threw. */
async function run(
  route: string,
  url: string,
  fn: (c: Context) => unknown,
  init?: RequestInit,
): Promise<Outcome> {
  const app = new Hono();
  app.all(route, async (c) => c.json({ value: await fn(c) }));
  app.onError((err, c) => {
    if (err instanceof ApiError) {
      return c.json(
        { code: err.code, field: err.field },
        err.status as 400 | 404 | 415,
      );
    }
    throw err;
  });
  const response = await app.request(`https://example.com${url}`, init);
  return { status: response.status, ...((await response.json()) as object) };
}

function thrown(fn: () => unknown): ApiError {
  try {
    fn();
  } catch (err) {
    if (err instanceof ApiError) {
      return err;
    }
    throw err;
  }
  throw new Error("Nothing was thrown");
}

describe("readJsonObject", () => {
  function read(body: string | undefined, contentType?: string) {
    return run("/", "/", (c) => readJsonObject(c), {
      method: "POST",
      body,
      headers: contentType === undefined ? {} : { "Content-Type": contentType },
    });
  }

  it.each([
    "application/json",
    "application/json; charset=utf-8",
    "Application/JSON ;charset=UTF-8",
  ])("reads an object sent as %s", async (contentType) => {
    expect(await read('{"title":"A"}', contentType)).toEqual({
      status: 200,
      value: { title: "A" },
    });
  });

  it.each([
    ["no Content-Type", undefined],
    ["text/plain", "text/plain"],
    ["application/jsonx", "application/jsonx"],
  ])("answers 415 for %s", async (_, contentType) => {
    const outcome = await read("{}", contentType);
    expect(outcome.status).toBe(415);
    expect(outcome.code).toBe("unsupported_media_type");
  });

  it.each([
    ["invalid JSON", "{"],
    ["an empty body", ""],
    ["an array", "[]"],
    ["null", "null"],
    ["a string", '"a"'],
  ])("answers 400 without a field for %s", async (_, body) => {
    const outcome = await read(body, "application/json");
    expect(outcome).toEqual({ status: 400, code: "invalid_request" });
  });

  it("uses the last value of a duplicated member", async () => {
    expect(await read('{"a":1,"a":2}', "application/json")).toEqual({
      status: 200,
      value: { a: 2 },
    });
  });
});

describe("rejectUnknownMembers", () => {
  it("accepts defined members", () => {
    expect(() =>
      rejectUnknownMembers({ title: "A" }, ["title", "description"]),
    ).not.toThrow();
  });

  it("answers 400 with the name of an undefined member", () => {
    const err = thrown(() =>
      rejectUnknownMembers({ title: "A", descripton: "B" }, [
        "title",
        "description",
      ]),
    );
    expect([err.status, err.code, err.field]).toEqual([
      400,
      "invalid_request",
      "descripton",
    ]);
  });

  it("rejects __proto__ parsed from JSON", () => {
    const body = JSON.parse('{"__proto__":{}}') as Record<string, unknown>;
    expect(thrown(() => rejectUnknownMembers(body, ["title"])).field).toBe(
      "__proto__",
    );
  });
});

describe("parseTextField", () => {
  function invalid(field: "title" | "description" | "note", value: unknown) {
    const err = thrown(() =>
      field === "title"
        ? parseTextField(field, value)
        : parseTextField(field, value),
    );
    return [err.status, err.code, err.field];
  }

  it("stores the value without leading and trailing whitespace", () => {
    expect(parseTextField("title", "  Report  ")).toBe("Report");
    expect(parseTextField("description", "\n Figures\tfor Q3 \n")).toBe(
      "Figures\tfor Q3",
    );
    expect(parseTextField("note", " Fix ")).toBe("Fix");
  });

  it("answers 422 for an empty title and stores an empty description or note as null", () => {
    expect(invalid("title", "")).toEqual([422, "invalid_field", "title"]);
    expect(invalid("title", " \t ")).toEqual([422, "invalid_field", "title"]);
    expect(parseTextField("description", "  ")).toBeNull();
    expect(parseTextField("note", "")).toBeNull();
  });

  it("accepts null for a description and a note", () => {
    expect(parseTextField("description", null)).toBeNull();
    expect(parseTextField("note", null)).toBeNull();
  });

  it.each([
    ["title", null],
    ["title", 1],
    ["description", 1],
    ["note", false],
    ["note", ["a"]],
  ] as const)("answers 400 for the %s %j", (field, value) => {
    expect(invalid(field, value)).toEqual([400, "invalid_request", field]);
  });

  it("answers 422 for a tab or line feed inside a title", () => {
    expect(invalid("title", "a\tb")).toEqual([422, "invalid_field", "title"]);
    expect(invalid("title", "a\nb")).toEqual([422, "invalid_field", "title"]);
  });

  it("accepts tabs and line feeds inside a description and a note", () => {
    expect(parseTextField("description", "a\tb\nc")).toBe("a\tb\nc");
    expect(parseTextField("note", "a\tb\nc")).toBe("a\tb\nc");
  });

  it.each([
    ["CR", "a\rb"],
    ["U+0000", "a\u0000b"],
    ["U+007F", "a\u007fb"],
    ["U+009F", "a\u009fb"],
    ["U+0085 at the end", "a\u0085"],
  ])("answers 422 for %s in every field", (_, value) => {
    expect(invalid("title", value)).toEqual([422, "invalid_field", "title"]);
    expect(invalid("description", value)).toEqual([
      422,
      "invalid_field",
      "description",
    ]);
    expect(invalid("note", value)).toEqual([422, "invalid_field", "note"]);
  });

  it("answers 422 for an unpaired surrogate", () => {
    expect(invalid("title", "a\ud800b")).toEqual([
      422,
      "invalid_field",
      "title",
    ]);
    expect(invalid("note", "\udc00")).toEqual([422, "invalid_field", "note"]);
  });

  it.each([
    ["title", 200],
    ["description", 2000],
    ["note", 1000],
  ] as const)("counts the %s limit of %i in code points", (field, limit) => {
    // Each emoji is two UTF-16 code units and one code point.
    const atLimit = "😀".repeat(limit);
    expect(
      field === "title"
        ? parseTextField(field, atLimit)
        : parseTextField(field, atLimit),
    ).toBe(atLimit);
    expect(invalid(field, `${atLimit}a`)).toEqual([
      422,
      "invalid_field",
      field,
    ]);
  });

  it("checks the length after removing whitespace", () => {
    const value = ` ${"a".repeat(200)} `;
    expect(parseTextField("title", value)).toBe("a".repeat(200));
  });
});

describe("artifactIdParam", () => {
  function param(path: string) {
    return run("/artifacts/:id", path, (c) => artifactIdParam(c));
  }

  it("returns an ID in the artifact ID format", async () => {
    expect(await param("/artifacts/xfhyrmwfppn8yh83svpg")).toEqual({
      status: 200,
      value: "xfhyrmwfppn8yh83svpg",
    });
  });

  it("reads a percent-encoded character as the character", async () => {
    expect(await param("/artifacts/%78fhyrmwfppn8yh83svpg")).toEqual({
      status: 200,
      value: "xfhyrmwfppn8yh83svpg",
    });
  });

  it.each([
    "/artifacts/xfhyrmwfppn8yh83svp",
    "/artifacts/XFHYRMWFPPN8YH83SVPG",
    "/artifacts/ifhyrmwfppn8yh83svpg",
    "/artifacts/xfhyrmwfppn8yh83sv%2Fg",
  ])("answers 404 for %s", async (path) => {
    expect(await param(path)).toEqual({ status: 404, code: "not_found" });
  });
});

describe("versionNumberParam", () => {
  function param(path: string) {
    return run("/versions/:n", path, (c) => versionNumberParam(c, "n"));
  }

  it.each([
    ["1", 1],
    ["42", 42],
    ["9007199254740991", 9007199254740991],
  ])("returns %s as a number", async (path, number) => {
    expect(await param(`/versions/${path}`)).toEqual({
      status: 200,
      value: number,
    });
  });

  it.each(["01", "1.0", "+1", "0", "-1", "1e3", "9007199254740992", "a"])(
    "answers 404 for %s",
    async (path) => {
      expect(await param(`/versions/${path}`)).toEqual({
        status: 404,
        code: "not_found",
      });
    },
  );
});

describe("parseQuery", () => {
  function query(search: string, allowed = ["path", "limit"]) {
    return run("/", `/${search}`, (c) =>
      Object.fromEntries(parseQuery(c, allowed)),
    );
  }

  it("returns no parameters without a query", async () => {
    expect(await query("")).toEqual({ status: 200, value: {} });
    expect(await query("?")).toEqual({ status: 200, value: {} });
  });

  it("decodes percent-encoded UTF-8 and reads + as a space", async () => {
    expect(await query("?path=a%2Fb+c%E3%81%82%2B&limit")).toEqual({
      status: 200,
      value: { path: "a/b cあ+", limit: "" },
    });
  });

  it.each([
    ["invalid UTF-8", "?path=a%FF", "path"],
    ["an encoded surrogate", "?path=%ED%A0%80", "path"],
    ["a malformed escape", "?path=%zz", "path"],
    ["a duplicated name", "?path=a&path=a", "path"],
    ["an undefined name", "?limit=1&paht=a", "paht"],
  ])("answers 400 for %s", async (_, search, field) => {
    expect(await query(search)).toEqual({
      status: 400,
      code: "invalid_request",
      field,
    });
  });

  it("answers 400 without a field for a name that is not valid UTF-8", async () => {
    expect(await query("?%FF=a")).toEqual({
      status: 400,
      code: "invalid_request",
    });
  });
});

/** Parsed query parameters with path, or without it when path is undefined. */
function pathQuery(path?: string): Map<string, string> {
  const query = new Map<string, string>();
  if (path !== undefined) {
    query.set("path", path);
  }
  return query;
}

describe("pathQueryParam", () => {
  it("returns the path", () => {
    expect(pathQueryParam(pathQuery("a/b c.html"))).toBe("a/b c.html");
  });

  it("answers 400 with the field path when it is missing", () => {
    const error = thrown(() => pathQueryParam(pathQuery()));
    expect([error.status, error.code, error.field]).toEqual([
      400,
      "invalid_request",
      "path",
    ]);
  });
});

describe("parseFilePath", () => {
  it.each<[string, string | undefined, number, string]>([
    ["no path", undefined, 400, "invalid_request"],
    ["a path that breaks the rules", "a//b.html", 422, "invalid_path"],
    ["a type that is not allowed", "a.exe", 422, "unsupported_file_type"],
  ])("answers %s with %i %s", (_, path, status, code) => {
    const error = thrown(() => parseFilePath(pathQuery(path)));
    expect([error.status, error.code]).toEqual([status, code]);
  });
});

describe("downloadFilePath", () => {
  it("returns a path that follows the rules", () => {
    const path = "資料/レポート 2026.html";
    expect(downloadFilePath(pathQuery(path))).toBe(path);
  });

  it("answers 400 with the field path when it is missing", () => {
    const error = thrown(() => downloadFilePath(pathQuery()));
    expect([error.status, error.code, error.field]).toEqual([
      400,
      "invalid_request",
      "path",
    ]);
  });

  it.each([
    "",
    "a/../index.html",
    "a//index.html",
    "/index.html",
    "a.exe",
    "README",
  ])("answers the path %j with 404 not_found", (path) => {
    const error = thrown(() => downloadFilePath(pathQuery(path)));
    expect([error.status, error.code, error.field]).toEqual([
      404,
      "not_found",
      undefined,
    ]);
  });
});

describe("parsePagination", () => {
  const position = { time: 1_800_000_000_000, id: "xfhyrmwfppn8yh83svpg" };

  it("defaults to 50 items from the start", () => {
    expect(parsePagination(new Map())).toEqual({
      limit: 50,
      after: null,
    });
  });

  it.each(["1", "100"])("accepts limit=%s", (limit) => {
    expect(parsePagination(new Map([["limit", limit]])).limit).toBe(
      Number(limit),
    );
  });

  it.each(["0", "101", "abc", "01", "1.5", "", "-1"])(
    "answers 400 for limit=%j",
    (limit) => {
      const err = thrown(() => parsePagination(new Map([["limit", limit]])));
      expect([err.status, err.field]).toEqual([400, "limit"]);
    },
  );

  function base64url(text: string): string {
    return btoa(text)
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/, "");
  }

  it("reads back the position of a cursor", () => {
    const cursor = encodeCursor(position);
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(cursor).toBe(base64url(`a.${position.time}.${position.id}`));
    expect(parsePagination(new Map([["cursor", cursor]])).after).toEqual(
      position,
    );
    const zero = { time: 0, id: position.id };
    expect(
      parsePagination(new Map([["cursor", encodeCursor(zero)]])).after,
    ).toEqual(zero);
  });

  function cursorError(cursor: string) {
    const err = thrown(() => parsePagination(new Map([["cursor", cursor]])));
    return [err.status, err.code, err.field];
  }

  it.each([
    ["characters outside base64url", "abc+def/"],
    ["padding", `${base64url(`a.1.${position.id}`)}==`],
    ["a length base64 cannot have", "a"],
    ["an empty cursor", ""],
    ["an unknown kind", base64url(`x.1.${position.id}`)],
    ["the kind t", base64url(`t.1.${position.id}`)],
    ["a time with a leading zero", base64url(`a.01.${position.id}`)],
    ["a negative time", base64url(`a.-1.${position.id}`)],
    ["a time of 2^53", base64url(`a.9007199254740992.${position.id}`)],
    ["a time of 17 digits", base64url(`a.10000000000000000.${position.id}`)],
    ["a malformed ID", base64url("a.1.XFHYRMWFPPN8YH83SVPG")],
    ["extra text", base64url(`a.1.${position.id}.`)],
  ])("answers 400 for %s", (_, cursor) => {
    expect(cursorError(cursor)).toEqual([400, "invalid_request", "cursor"]);
  });
});
