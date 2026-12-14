import { describe, expect, test } from "vitest";
import {
  adminPath,
  readReturnTarget,
  safeReturnTarget,
  signInPath,
} from "./returnTarget";
import { basename } from "./routes";

const accepted = [
  "/manage/",
  "/manage/artifacts/abc",
  "/manage/artifacts/abc?x=1",
  "/manage/artifacts/new/",
  "/manage/?q=a%20b",
  "/manage/?q=%E3%81%82",
  "/manage/%2F%2Fevil",
  "/manage/%5Cevil",
  "/manage/a%00",
  "/manage/%252e%252e/x",
];

const refused = [
  "",
  "/manage",
  "/other",
  "/manageX/a",
  "/MANAGE/a",
  "/api/v1/artifacts",
  "/raw/abc/1/index.html",
  "/artifact/abc",
  "https://evil.example/manage/",
  "//evil.example/manage/",
  "/\\evil.example",
  "\\/evil.example",
  "/manage/\\..\\x",
  "javascript:alert(1)",
  "/manage/../x",
  "/manage/a/../../x",
  "/manage/./a",
  "/manage/%2e%2e/x",
  "/manage/%2E%2E/x",
  "/manage/.%2e/x",
  "/manage/a\tb",
  "/manage/a\nb",
  "/manage/\u0000",
  "/manage/\u0085",
  " /manage/",
  "/manage/ ",
  "/manage/?q=a b",
  "/manage/ ",
  "/manage/ ",
  "/manage/é",
  "/manage/?q=あ",
  "/manage/a#frag",
  "/manage/a?",
  "/manage/a?#",
  "/manage//evil.example",
  "/manage/sign-in",
  "/manage/sign-in/",
  "/manage/sign-in?returnTo=%2Fmanage%2F",
];

function returnTo(value: string) {
  return new URLSearchParams({ returnTo: value });
}

describe("safeReturnTarget", () => {
  test.each(accepted)("accepts %j", (value) => {
    expect(safeReturnTarget(value)).toBe(value);
  });

  test.each([null, ...refused])("refuses %j", (value) => {
    expect(safeReturnTarget(value)).toBe("/manage/");
  });

  test("its fallback is the basename of the routes", () => {
    expect(adminPath).toBe(basename);
  });
});

describe("readReturnTarget", () => {
  test("returns the return target without the basename", () => {
    expect(
      readReturnTarget(
        new URLSearchParams("returnTo=%2Fmanage%2Fartifacts%2Fabc%3Fx%3D1"),
      ),
    ).toBe("/artifacts/abc?x=1");
  });

  test("returns / for /manage/", () => {
    expect(readReturnTarget(new URLSearchParams("returnTo=%2Fmanage%2F"))).toBe(
      "/",
    );
  });

  test("returns / without a return target", () => {
    expect(readReturnTarget(new URLSearchParams(""))).toBe("/");
  });

  test.each(refused)("returns / for %j", (value) => {
    expect(readReturnTarget(returnTo(value))).toBe("/");
  });

  test("reads only the first return target", () => {
    expect(
      readReturnTarget(
        new URLSearchParams("returnTo=%2Fx&returnTo=%2Fmanage%2Fa"),
      ),
    ).toBe("/");
  });

  test.each(accepted)("returns %j without /manage", (value) => {
    const target = readReturnTarget(returnTo(value));
    expect(target).toBe(value.slice("/manage".length));
    expect(target.startsWith("/")).toBe(true);
    expect(target.startsWith("//")).toBe(false);
  });
});

describe("signInPath", () => {
  test("carries the path and query of the request without the fragment", () => {
    expect(
      signInPath(
        new Request("http://localhost/manage/artifacts/abc?x=1&y=%2F#h"),
      ),
    ).toBe("/sign-in?returnTo=%2Fmanage%2Fartifacts%2Fabc%3Fx%3D1%26y%3D%252F");
  });

  test("its return target reads back as the same screen", () => {
    const path = signInPath(
      new Request("http://localhost/manage/artifacts/abc?x=1&y=%2F#h"),
    );
    const search = path.slice(path.indexOf("?"));
    expect(readReturnTarget(new URLSearchParams(search))).toBe(
      "/artifacts/abc?x=1&y=%2F",
    );
  });

  test("does not carry Sign in itself", () => {
    expect(
      signInPath(
        new Request("http://localhost/manage/sign-in?returnTo=%2Fmanage%2Fa"),
      ),
    ).toBe("/sign-in?returnTo=%2Fmanage%2F");
  });
});
