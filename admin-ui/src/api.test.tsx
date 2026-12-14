import { type RouteObject, redirect } from "react-router";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ApiError, apiErrorCodes, apiJson, apiRequest } from "./api";
import { readReturnTarget } from "./returnTarget";
import { renderAt, routesWith } from "./testing";

function answer(status: number, body: BodyInit | null = null) {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => new Response(body, { status }));
}

function answerJson(status: number, value: unknown) {
  return answer(status, JSON.stringify(value));
}

function requestFor(path = "/manage/") {
  return new Request(`http://localhost${path}`);
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (error: unknown) => error,
  );
}

async function apiErrorOf(promise: Promise<unknown>) {
  const error = await rejectionOf(promise);
  expect(error).toBeInstanceOf(ApiError);
  const { status, code, message, field } = error as ApiError;
  return { status, code, message, field };
}

function Screen() {
  return <h1>Screen</h1>;
}

const needsSession: RouteObject = {
  path: "needs-session",
  loader: ({ request }) => apiJson(request, "/artifacts"),
  Component: Screen,
};

// An action written by the rule in the spec: it returns only ApiError.
const form: RouteObject = {
  id: "form",
  path: "form",
  action: async ({ request }) => {
    try {
      await apiJson(request, "/artifacts", {
        method: "POST",
        json: { title: "x" },
      });
      return null;
    } catch (error) {
      if (error instanceof ApiError) {
        return { error };
      }
      throw error;
    }
  },
  Component: Screen,
};

const afterSignIn: RouteObject = {
  path: "after-sign-in",
  loader: ({ request }) => {
    throw redirect(readReturnTarget(new URL(request.url).searchParams));
  },
  Component: Screen,
};

function formData() {
  const data = new FormData();
  data.set("title", "x");
  return data;
}

describe("API client", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("requests", () => {
    test("a GET goes to /api/v1 on the same origin with the route's signal", async () => {
      const fetch = answerJson(200, { items: [] });
      const request = requestFor();

      await expect(apiJson(request, "/artifacts?limit=50")).resolves.toEqual({
        items: [],
      });

      expect(fetch).toHaveBeenCalledTimes(1);
      const [url, init] = fetch.mock.calls[0];
      expect(url).toBe("/api/v1/artifacts?limit=50");
      expect(init?.method).toBe("GET");
      expect(init?.credentials).toBe("same-origin");
      expect(init?.signal).toBe(request.signal);
      const headers = new Headers(init?.headers);
      expect(headers.get("Accept")).toBe("application/json");
      expect(headers.has("Content-Type")).toBe(false);
    });

    test("a JSON body is sent as application/json", async () => {
      const fetch = answerJson(201, { id: "abc" });

      await apiJson(requestFor(), "/artifacts", {
        method: "POST",
        json: { title: "x" },
      });

      const [, init] = fetch.mock.calls[0];
      expect(init?.method).toBe("POST");
      expect(init?.body).toBe('{"title":"x"}');
      expect(new Headers(init?.headers).get("Content-Type")).toBe(
        "application/json",
      );
    });

    test("a file is sent as the body as it is", async () => {
      const fetch = answer(204);
      const file = new Blob(["<p>x</p>"], { type: "text/html" });

      await apiRequest(requestFor(), "/artifacts/abc/versions/1/file", {
        method: "PUT",
        body: file,
      });

      const [, init] = fetch.mock.calls[0];
      expect(init?.method).toBe("PUT");
      expect(init?.body).toBe(file);
      expect(new Headers(init?.headers).has("Content-Type")).toBe(false);
    });

    test("204 gives undefined", async () => {
      answer(204);
      await expect(
        apiJson(requestFor(), "/artifacts/abc", { method: "DELETE" }),
      ).resolves.toBeUndefined();
    });
  });

  describe("errors", () => {
    test("an error body gives its code, message and field", async () => {
      answerJson(422, {
        error: { code: "invalid_field", message: "m", field: "title" },
      });
      expect(await apiErrorOf(apiJson(requestFor(), "/artifacts"))).toEqual({
        status: 422,
        code: "invalid_field",
        message: "m",
        field: "title",
      });
    });

    test("an error body without a field gives no field", async () => {
      answerJson(409, { error: { code: "last_version", message: "m" } });
      expect(await apiErrorOf(apiJson(requestFor(), "/artifacts"))).toEqual({
        status: 409,
        code: "last_version",
        message: "m",
        field: undefined,
      });
    });

    test("a field that is not a string is left out", async () => {
      answerJson(422, {
        error: { code: "invalid_field", message: "m", field: 1 },
      });
      expect(await apiErrorOf(apiJson(requestFor(), "/artifacts"))).toEqual({
        status: 422,
        code: "invalid_field",
        message: "m",
        field: undefined,
      });
    });

    test.each([
      ["no body", 502, null],
      ["an HTML body", 500, "<!doctype html><title>Error</title>"],
      ["a body without error", 400, '{"message":"x"}'],
      ["error that is a string", 400, '{"error":"x"}'],
      ["error that is null", 400, '{"error":null}'],
      [
        "a code that is not a string",
        400,
        '{"error":{"code":1,"message":"m"}}',
      ],
      [
        "a message that is not a string",
        400,
        '{"error":{"code":"invalid_request","message":2}}',
      ],
      ["an array", 400, "[]"],
      [
        "a code that is not listed",
        418,
        '{"error":{"code":"teapot","message":"m"}}',
      ],
    ])("%s gives internal_error with the status", async (_, status, body) => {
      answer(status, body);
      expect(await apiErrorOf(apiJson(requestFor(), "/artifacts"))).toEqual({
        status,
        code: "internal_error",
        message: "The registry did not answer as expected.",
        field: undefined,
      });
    });

    test("a successful response whose body is not JSON gives internal_error", async () => {
      answer(200, "not json");
      expect(
        await apiErrorOf(apiJson(requestFor(), "/artifacts")),
      ).toMatchObject({ status: 200, code: "internal_error" });
    });

    test.each(apiErrorCodes)("the code %s is kept", async (code) => {
      answerJson(400, { error: { code, message: "m" } });
      expect(
        await apiErrorOf(apiJson(requestFor(), "/artifacts")),
      ).toMatchObject({ status: 400, code });
    });

    test("403 passkey_required is an ApiError, not a redirect", async () => {
      answerJson(403, { error: { code: "passkey_required", message: "m" } });
      expect(
        await apiErrorOf(
          apiRequest(requestFor(), "/artifacts/abc", { method: "DELETE" }),
        ),
      ).toMatchObject({ status: 403, code: "passkey_required" });
    });

    test("a failed fetch gives network_error with status 0", async () => {
      vi.spyOn(globalThis, "fetch").mockRejectedValue(
        new TypeError("Failed to fetch"),
      );
      expect(await apiErrorOf(apiJson(requestFor(), "/artifacts"))).toEqual({
        status: 0,
        code: "network_error",
        message: "The registry could not be reached.",
        field: undefined,
      });
    });

    test("a cancelled request throws the fetch error as it is", async () => {
      const controller = new AbortController();
      controller.abort();
      const request = new Request("http://localhost/manage/", {
        signal: controller.signal,
      });
      const aborted = new DOMException("aborted", "AbortError");
      vi.spyOn(globalThis, "fetch").mockRejectedValue(aborted);

      expect(await rejectionOf(apiJson(request, "/artifacts"))).toBe(aborted);
    });
  });

  describe("401", () => {
    test("throws a redirect to Sign in with the request as the return target", async () => {
      answerJson(401, { error: { code: "unauthenticated", message: "m" } });

      const thrown = await rejectionOf(
        apiRequest(requestFor("/manage/artifacts/abc?x=1"), "/artifacts/abc"),
      );

      expect(thrown).toBeInstanceOf(Response);
      const response = thrown as Response;
      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toBe(
        "/sign-in?returnTo=%2Fmanage%2Fartifacts%2Fabc%3Fx%3D1",
      );
    });

    test("from a loader opens Sign in with the screen as the return target", async () => {
      answerJson(401, { error: { code: "unauthenticated", message: "m" } });

      const { router, screen } = await renderAt(
        "/manage/needs-session?x=1",
        routesWith(needsSession),
      );

      await expect
        .element(screen.getByRole("heading", { level: 1, name: "Sign in" }))
        .toBeVisible();
      expect(router.state.location.pathname).toBe("/manage/sign-in");
      expect(
        new URLSearchParams(router.state.location.search).get("returnTo"),
      ).toBe("/manage/needs-session?x=1");
    });

    test("from an action opens Sign in with the form's screen as the return target", async () => {
      const { router, screen } = await renderAt(
        "/manage/form",
        routesWith(form),
      );
      await expect
        .element(screen.getByRole("heading", { level: 1, name: "Screen" }))
        .toBeVisible();
      answerJson(401, { error: { code: "unauthenticated", message: "m" } });

      await router.navigate("/form", {
        formMethod: "post",
        formData: formData(),
      });

      await expect
        .element(screen.getByRole("heading", { level: 1, name: "Sign in" }))
        .toBeVisible();
      expect(router.state.location.pathname).toBe("/manage/sign-in");
      expect(
        new URLSearchParams(router.state.location.search).get("returnTo"),
      ).toBe("/manage/form");
      expect(router.state.actionData).toBeNull();
    });

    test("an action returns the ApiError of other errors", async () => {
      const { router, screen } = await renderAt(
        "/manage/form",
        routesWith(form),
      );
      await expect
        .element(screen.getByRole("heading", { level: 1, name: "Screen" }))
        .toBeVisible();
      answerJson(422, {
        error: { code: "invalid_field", message: "m", field: "title" },
      });

      await router.navigate("/form", {
        formMethod: "post",
        formData: formData(),
      });

      expect(router.state.location.pathname).toBe("/manage/form");
      const error = router.state.actionData?.form?.error;
      expect(error).toBeInstanceOf(ApiError);
      expect(error.code).toBe("invalid_field");
    });

    test("from a fetcher's action returns to the route the fetcher called", async () => {
      const { router, screen } = await renderAt(
        "/manage/?q=1",
        routesWith(form),
      );
      await expect
        .element(screen.getByRole("heading", { level: 1, name: "Artifacts" }))
        .toBeVisible();
      answerJson(401, { error: { code: "unauthenticated", message: "m" } });

      await router.fetch("fetcher", router.routes[0].id, "/form", {
        formMethod: "post",
        formData: formData(),
      });

      await expect
        .element(screen.getByRole("heading", { level: 1, name: "Sign in" }))
        .toBeVisible();
      expect(router.state.location.pathname).toBe("/manage/sign-in");
      expect(
        new URLSearchParams(router.state.location.search).get("returnTo"),
      ).toBe("/manage/form");
    });
  });

  describe("after signing in", () => {
    test("a redirect to the return target opens that screen", async () => {
      const { router, screen } = await renderAt(
        "/manage/after-sign-in?returnTo=%2Fmanage%2Fartifacts%2Fabc%3Fx%3D1",
        routesWith(afterSignIn),
      );

      await expect
        .element(
          screen.getByRole("heading", { level: 1, name: "Artifact detail" }),
        )
        .toBeVisible();
      expect(router.state.location.pathname).toBe("/manage/artifacts/abc");
      expect(router.state.location.search).toBe("?x=1");
    });

    test("a redirect for a refused return target opens Artifacts", async () => {
      const { router, screen } = await renderAt(
        "/manage/after-sign-in?returnTo=%2Fother",
        routesWith(afterSignIn),
      );

      await expect
        .element(screen.getByRole("heading", { level: 1, name: "Artifacts" }))
        .toBeVisible();
      expect(router.state.location.pathname).toBe("/manage/");
    });
  });
});
