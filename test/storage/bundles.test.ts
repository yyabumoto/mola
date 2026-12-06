import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  type BundleFile,
  type FileBody,
  storeVersion,
} from "../../src/storage/bundles";
import { randomArtifactId } from "../helpers";

/** env.BUCKET with some of its methods replaced. */
function wrapBucket(overrides: Partial<R2Bucket>): R2Bucket {
  return new Proxy(env.BUCKET, {
    get(target, property) {
      if (Object.hasOwn(overrides, property)) {
        return overrides[property as keyof R2Bucket];
      }
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function listKeys(prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await env.BUCKET.list({ prefix, cursor });
    keys.push(...page.objects.map((object) => object.key));
    if (!page.truncated) {
      return keys;
    }
    cursor = page.cursor;
  }
}

async function readText(key: string): Promise<string | undefined> {
  return (await env.BUCKET.get(key))?.text();
}

const INDEX: BundleFile = { path: "index.html", body: "<p>v1</p>" };

describe("storeVersion", () => {
  it("版のファイルを <id>/<version>/<path> に保存し、版マーカーを空で作る", async () => {
    const id = randomArtifactId();
    const result = await storeVersion(env.BUCKET, id, 1, [
      INDEX,
      { path: "assets/app.js", body: "console.log(1);" },
    ]);
    expect(result).toEqual({ ok: true });
    expect(await listKeys(`${id}/`)).toEqual([
      `${id}/1`,
      `${id}/1/assets/app.js`,
      `${id}/1/index.html`,
    ]);
    expect(await readText(`${id}/1/index.html`)).toBe("<p>v1</p>");
    expect(await readText(`${id}/1/assets/app.js`)).toBe("console.log(1);");
    const marker = await env.BUCKET.head(`${id}/1`);
    expect(marker?.size).toBe(0);
    expect(marker?.httpMetadata).toEqual({});
    expect(marker?.customMetadata).toEqual({});
  });

  it("body が string、ArrayBuffer、ArrayBufferView、Blob のどれでも、読み出した本文が一致する", async () => {
    const id = randomArtifactId();
    await storeVersion(env.BUCKET, id, 1, [
      { path: "string.txt", body: "string body" },
      {
        path: "buffer.txt",
        body: await new Blob(["buffer body"]).arrayBuffer(),
      },
      { path: "view.txt", body: new TextEncoder().encode("view body") },
      { path: "blob.txt", body: new Blob(["blob body"]) },
    ]);
    expect(await readText(`${id}/1/string.txt`)).toBe("string body");
    expect(await readText(`${id}/1/buffer.txt`)).toBe("buffer body");
    expect(await readText(`${id}/1/view.txt`)).toBe("view body");
    expect(await readText(`${id}/1/blob.txt`)).toBe("blob body");
  });

  it("最大の版番号と 986 バイトのパスで、1,024 バイトのキーに保存できる", async () => {
    const id = randomArtifactId();
    const path = `${"a".repeat(981)}.html`;
    const key = `${id}/${Number.MAX_SAFE_INTEGER}/${path}`;
    expect(new TextEncoder().encode(key).length).toBe(1024);
    const result = await storeVersion(env.BUCKET, id, Number.MAX_SAFE_INTEGER, [
      { path, body: "max" },
    ]);
    expect(result).toEqual({ ok: true });
    expect(await readText(key)).toBe("max");
  });

  it("保存したファイルの Content-Type は表の値になる", async () => {
    const id = randomArtifactId();
    await storeVersion(env.BUCKET, id, 1, [
      INDEX,
      { path: "app.js", body: "" },
      { path: "Logo.PNG", body: "" },
    ]);
    const typeOf = async (path: string) =>
      (await env.BUCKET.head(`${id}/1/${path}`))?.httpMetadata?.contentType;
    expect(await typeOf("index.html")).toBe("text/html; charset=utf-8");
    expect(await typeOf("app.js")).toBe("text/javascript; charset=utf-8");
    expect(await typeOf("Logo.PNG")).toBe("image/png");
  });

  it("同じ版に 2 回目を保存すると version-exists を返し、既存のファイルを変えず、新しいファイルも作らない", async () => {
    const id = randomArtifactId();
    await storeVersion(env.BUCKET, id, 1, [INDEX]);
    const result = await storeVersion(env.BUCKET, id, 1, [
      { path: "index.html", body: "<p>overwritten</p>" },
      { path: "new.html", body: "<p>new</p>" },
    ]);
    expect(result).toEqual({ ok: false, reason: "version-exists" });
    expect(await readText(`${id}/1/index.html`)).toBe("<p>v1</p>");
    expect(await env.BUCKET.head(`${id}/1/new.html`)).toBeNull();
  });

  it("同じ版への同時の保存は 1 つだけ成功する", async () => {
    const id = randomArtifactId();
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) =>
        storeVersion(env.BUCKET, id, 1, [
          { path: "index.html", body: `<p>${i}</p>` },
        ]),
      ),
    );
    const succeeded = results.filter(
      (result) => result.status === "fulfilled" && result.value.ok,
    );
    expect(succeeded).toHaveLength(1);
    expect(await listKeys(`${id}/`)).toEqual([`${id}/1`, `${id}/1/index.html`]);
  });

  it("版のファイルを削除した後、同じ版には保存できない", async () => {
    const id = randomArtifactId();
    await storeVersion(env.BUCKET, id, 1, [INDEX]);
    await env.BUCKET.delete(`${id}/1/index.html`);
    const result = await storeVersion(env.BUCKET, id, 1, [INDEX]);
    expect(result).toEqual({ ok: false, reason: "version-exists" });
    expect(await listKeys(`${id}/`)).toEqual([`${id}/1`]);
  });

  it("別の版番号と別の artifact には保存できる", async () => {
    const id = randomArtifactId();
    const other = randomArtifactId();
    await storeVersion(env.BUCKET, id, 1, [INDEX]);
    expect(await storeVersion(env.BUCKET, id, 2, [INDEX])).toEqual({
      ok: true,
    });
    expect(await storeVersion(env.BUCKET, id, 10, [INDEX])).toEqual({
      ok: true,
    });
    expect(await storeVersion(env.BUCKET, other, 1, [INDEX])).toEqual({
      ok: true,
    });
  });

  it("ファイルの書き込みが途中で失敗すると例外を投げ、同じ版での再実行は version-exists になる", async () => {
    const id = randomArtifactId();
    let calls = 0;
    const bucket = wrapBucket({
      put: ((...args: Parameters<R2Bucket["put"]>) => {
        calls += 1;
        if (calls === 2) {
          return Promise.reject(new Error("injected failure"));
        }
        return env.BUCKET.put(...args);
      }) as R2Bucket["put"],
    });
    await expect(
      storeVersion(bucket, id, 1, [INDEX, { path: "a.css", body: "" }]),
    ).rejects.toThrow("injected failure");
    expect(await storeVersion(env.BUCKET, id, 1, [INDEX])).toEqual({
      ok: false,
      reason: "version-exists",
    });
  });

  it("版マーカーを取った後にファイルのキーがすでにあると例外を投げ、既存のファイルを変えない", async () => {
    const id = randomArtifactId();
    await env.BUCKET.put(`${id}/1/index.html`, "existing");
    const stored = storeVersion(env.BUCKET, id, 1, [INDEX]);
    await expect(stored).rejects.toThrow(Error);
    await expect(stored).rejects.not.toThrow(TypeError);
    expect(await readText(`${id}/1/index.html`)).toBe("existing");
  });

  it("引数が不正なときは TypeError を投げ、版マーカーもファイルも作らない", async () => {
    const invalidIds = [
      "",
      "short",
      "ABCDEFGHJKMNPQRSTVWX",
      "iiiiiiiiiiiiiiiiiiii",
      "uuuuuuuuuuuuuuuuuuuu",
      `${randomArtifactId()}0`,
    ];
    for (const id of invalidIds) {
      await expect(
        storeVersion(env.BUCKET, id, 1, [INDEX]),
        id,
      ).rejects.toThrow(TypeError);
      expect(await listKeys(`${id}/`)).toEqual([]);
    }

    const id = randomArtifactId();
    for (const version of [0, -1, 1.5, Number.NaN]) {
      await expect(
        storeVersion(env.BUCKET, id, version, [INDEX]),
        String(version),
      ).rejects.toThrow(TypeError);
    }
    const invalidFiles: BundleFile[][] = [
      [],
      [{ path: "a/../b.html", body: "" }],
      [{ path: "a.exe", body: "" }],
      [INDEX, { path: "a.css", body: "" }, INDEX],
      [
        {
          path: "index.html",
          body: new Blob([]).stream() as unknown as FileBody,
        },
      ],
    ];
    for (const files of invalidFiles) {
      await expect(
        storeVersion(env.BUCKET, id, 1, files),
        JSON.stringify(files.map((file) => file.path)),
      ).rejects.toThrow(TypeError);
    }
    expect(await listKeys(`${id}/`)).toEqual([]);
    expect(await env.BUCKET.head(`${id}/1`)).toBeNull();
  });
});
