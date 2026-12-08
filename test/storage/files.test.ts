import { describe, expect, it } from "vitest";
import { contentTypeFor, isValidFilePath } from "../../src/storage/files";

describe("contentTypeFor", () => {
  it("returns the Content-Type for every extension in the table", () => {
    const expected: [string, string][] = [
      ["index.html", "text/html; charset=utf-8"],
      ["index.htm", "text/html; charset=utf-8"],
      ["style.css", "text/css; charset=utf-8"],
      ["app.js", "text/javascript; charset=utf-8"],
      ["app.mjs", "text/javascript; charset=utf-8"],
      ["data.json", "application/json"],
      ["notes.txt", "text/plain; charset=utf-8"],
      ["image.png", "image/png"],
      ["image.jpg", "image/jpeg"],
      ["image.jpeg", "image/jpeg"],
      ["image.gif", "image/gif"],
      ["image.webp", "image/webp"],
      ["image.svg", "image/svg+xml"],
      ["font.woff2", "font/woff2"],
      ["font.woff", "font/woff"],
      ["font.ttf", "font/ttf"],
      ["font.otf", "font/otf"],
    ];
    for (const [path, type] of expected) {
      expect(contentTypeFor(path), path).toBe(type);
    }
  });

  it("ignores the case of the extension", () => {
    expect(contentTypeFor("INDEX.HTML")).toBe("text/html; charset=utf-8");
    expect(contentTypeFor("a.Png")).toBe("image/png");
  });

  it("uses the extension of the last segment in a path with directories", () => {
    expect(contentTypeFor("assets.css/app.js")).toBe(
      "text/javascript; charset=utf-8",
    );
  });

  it("returns null for an unknown extension or a path without one", () => {
    for (const path of ["a.exe", "a.wasm", "a.map", "LICENSE", "a.tar.gz"]) {
      expect(contentTypeFor(path), path).toBeNull();
    }
  });
});

describe("isValidFilePath", () => {
  it("accepts a path that is a valid sequence of segments", () => {
    for (const path of [
      "index.html",
      "assets/app.js",
      "日本語/ファイル.html",
      "a.b.c.css",
    ]) {
      expect(isValidFilePath(path), path).toBe(true);
    }
  });

  it("rejects paths with empty, . or .. segments or backslashes", () => {
    for (const path of [
      "",
      "/a",
      "a/",
      "a//b",
      "./a",
      "a/./b",
      "a/../b",
      "..",
      "a\\b",
    ]) {
      expect(isValidFilePath(path), path).toBe(false);
    }
  });

  it("rejects paths with control characters or unpaired surrogates", () => {
    for (const path of [
      "a\u0000b",
      "a\nb",
      "a\u007fb",
      "a\ud800b",
      "a\udc00",
    ]) {
      expect(isValidFilePath(path), JSON.stringify(path)).toBe(false);
    }
  });

  it("accepts exactly 986 UTF-8 bytes and rejects 987", () => {
    // 3 bytes per character in UTF-8.
    const multibyte = "あ".repeat(328);
    expect(isValidFilePath("a".repeat(986))).toBe(true);
    expect(isValidFilePath(`${multibyte}aa`)).toBe(true);
    expect(isValidFilePath("a".repeat(987))).toBe(false);
    expect(isValidFilePath(`${multibyte}aaa`)).toBe(false);
  });
});
