import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const checkBuild = path.join(import.meta.dirname, "check-build.ts");

function page(head: string, body = ""): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>mola</title>
    <script type="module" crossorigin src="/manage/assets/index-a1.js"></script>
    <link rel="stylesheet" crossorigin href="/manage/assets/index-b2.css">
    ${head}
  </head>
  <body>
    <div id="root"></div>
    ${body}
  </body>
</html>
`;
}

const valid: Record<string, string> = {
  "index.html": page(""),
  "assets/index-a1.js": 'const isData = (url) => url.protocol === "data:";\n',
  "assets/index-b2.css": "body { margin: 0; }\n",
};

// Runs the check as a command, so the exit code and the output are tested
// as CI sees them.
function check(files: Record<string, string>) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "check-build-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(directory, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
    const result = spawnSync(process.execPath, [checkBuild, directory], {
      encoding: "utf8",
    });
    return { status: result.status, stderr: result.stderr };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test("passes a build with only external scripts and styles", () => {
  assert.equal(check(valid).status, 0);
});

test("fails on an inline script", () => {
  const result = check({
    ...valid,
    "index.html": page("<script>console.log(1)</script>"),
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /index\.html: inline script/);
});

test("fails on a script with src and content", () => {
  const result = check({
    ...valid,
    "index.html": page('<script src="/manage/x.js">console.log(1)</script>'),
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /inline script/);
});

test("fails on a style element", () => {
  const result = check({
    ...valid,
    "index.html": page("<style>body { margin: 0; }</style>"),
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /style element/);
});

test("fails on a style attribute", () => {
  const result = check({
    ...valid,
    "index.html": page("", '<p style="color: red">x</p>'),
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /style attribute/);
});

test("fails on an event handler attribute", () => {
  const result = check({
    ...valid,
    "index.html": page("", '<img src="/manage/x.png" onload="go()">'),
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /event handler attribute/);
});

test("passes a script that is only in a comment", () => {
  const result = check({
    ...valid,
    "index.html": page("<!-- <script>console.log(1)</script> -->"),
  });
  assert.equal(result.status, 0);
});

test("fails on a data: URI in CSS", () => {
  const result = check({
    ...valid,
    "assets/index-b2.css": "a { background: url(data:image/png;base64,AAAA); }",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /index-b2\.css: data: URI: data:image\/png;/);
});

test("fails on a data: URI in JS", () => {
  const result = check({
    ...valid,
    "assets/index-a1.js": 'const font = "data:font/woff2;base64,AAAA";\n',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /index-a1\.js: data: URI/);
});

test("fails on a data: URI in a nested directory", () => {
  const result = check({
    ...valid,
    "assets/nested/x.svg": '<image href="data:image/svg+xml,<svg/>"/>',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /x\.svg: data: URI/);
});

test("passes data: without a media type", () => {
  const result = check({
    ...valid,
    "assets/index-a1.js": 'const a = "data:";\nurl.startsWith("data:");\n',
  });
  assert.equal(result.status, 0);
});

test("fails without index.html", () => {
  const result = check(
    Object.fromEntries(
      Object.entries(valid).filter(([name]) => name !== "index.html"),
    ),
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /index\.html: not found/);
});
