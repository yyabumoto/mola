import { afterEach, describe, expect, it, vi } from "vitest";
import { extractTitle, TITLE_SCAN_LIMIT_BYTES } from "../../src/html/title";

const LIMIT = TITLE_SCAN_LIMIT_BYTES;

interface SourceStats {
  /** Bytes the consumer pulled from the source. */
  pulled: number;
  cancelled: boolean;
}

/**
 * A stream of the UTF-8 bytes of html in chunks of chunkSize bytes, made only
 * when pulled, that records how much was pulled and whether it was cancelled.
 */
function source(
  html: string,
  chunkSize: number,
): { stream: ReadableStream<Uint8Array>; stats: SourceStats } {
  const bytes = new TextEncoder().encode(html);
  const stats: SourceStats = { pulled: 0, cancelled: false };
  let offset = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (offset >= bytes.byteLength) {
          controller.close();
          return;
        }
        const chunk = bytes.slice(offset, offset + chunkSize);
        offset += chunk.byteLength;
        stats.pulled += chunk.byteLength;
        controller.enqueue(chunk);
      },
      cancel() {
        stats.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, stats };
}

/** Counts the bytes of every body passed to HTMLRewriter.transform. */
function countRewriterInput(): { bytes: number } {
  const counted = { bytes: 0 };
  const transform = HTMLRewriter.prototype.transform;
  vi.spyOn(HTMLRewriter.prototype, "transform").mockImplementation(function (
    this: HTMLRewriter,
    response: Response,
  ) {
    const body = (response.body as ReadableStream<Uint8Array>).pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          counted.bytes += chunk.byteLength;
          controller.enqueue(chunk);
        },
      }),
    );
    return transform.call(this, new Response(body, response));
  });
  return counted;
}

/** Records whether the body returned by HTMLRewriter.transform is cancelled. */
function observeRewriterOutput(): { cancelled: boolean } {
  const observed = { cancelled: false };
  const transform = HTMLRewriter.prototype.transform;
  vi.spyOn(HTMLRewriter.prototype, "transform").mockImplementation(function (
    this: HTMLRewriter,
    response: Response,
  ) {
    const transformed = transform.call(this, response);
    const reader = (transformed.body as ReadableStream<Uint8Array>).getReader();
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
          } else {
            controller.enqueue(value);
          }
        },
        async cancel(reason) {
          observed.cancelled = true;
          await reader.cancel(reason);
        },
      },
      { highWaterMark: 0 },
    );
    return new Response(body, transformed);
  });
  return observed;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("extractTitle", () => {
  it.each([
    [
      "a simple title",
      "<html><head><title>Report</title></head></html>",
      "Report",
    ],
    [
      "whitespace inside and around",
      "<title>  Q3 \n\t report  </title>",
      "Q3 report",
    ],
    ["only the first title", "<title>One</title><title>Two</title>", "One"],
    ["an empty first title", "<title></title><title>Two</title>", null],
    [
      "a title of an SVG image before the HTML title",
      "<svg><title>Icon</title></svg><title>Page</title>",
      "Page",
    ],
    [
      "a title inside a template",
      "<template><div><title>T</title></div></template><title>Page</title>",
      "Page",
    ],
    [
      "titles in a comment and a script",
      "<!-- <title>C</title> --><script>'<title>S</title>'</script><title>Page</title>",
      "Page",
    ],
    ["a tag inside a title", "<title>A <b>B</b></title>", "A <b>B</b>"],
    ["an uppercase tag", "<TITLE>Big</TITLE>", "Big"],
    ["a title that is not closed", "<title>Open title", "Open title"],
    ["no title", "<html><body><h1>Heading</h1></body></html>", null],
    ["a title of whitespace", "<title> \n </title>", null],
  ])("handles %s", async (_, html, expected) => {
    expect(await extractTitle(html)).toBe(expected);
  });

  it.each([
    ["the named references", "&amp;&lt;&gt;&quot;&apos;", "&<>\"'"],
    ["&nbsp; as whitespace", "a&nbsp;b", "a b"],
    ["numeric references", "&#66;&#x41;&#X42;&#0067;", "BABC"],
    [
      "references to 0, a surrogate and past U+10FFFF",
      "&#0;|&#xD800;|&#x110000;",
      "�|�|�",
    ],
    [
      "other named references and references without a semicolon",
      "&eacute; &amp &#66",
      "&eacute; &amp &#66",
    ],
  ])("replaces %s", async (_, raw, expected) => {
    expect(await extractTitle(`<title>${raw}</title>`)).toBe(expected);
  });

  it("replaces control characters with spaces", async () => {
    expect(
      await extractTitle("<title>a\u0001b\u007fc&#x85;d&#1;</title>"),
    ).toBe("a b c d");
  });

  it("cuts the title to 200 code points", async () => {
    expect(await extractTitle(`<title>${"😀".repeat(201)}</title>`)).toBe(
      "😀".repeat(200),
    );
  });

  it("removes trailing whitespace left by the cut", async () => {
    expect(await extractTitle(`<title>${"a".repeat(199)} b</title>`)).toBe(
      "a".repeat(199),
    );
  });

  it("reads an ArrayBuffer", async () => {
    const bytes = new TextEncoder().encode("<title>Bytes ～</title>");
    expect(await extractTitle(bytes.buffer as ArrayBuffer)).toBe("Bytes ～");
  });

  it("joins a title that arrives in many chunks", async () => {
    const { stream } = source(
      `<title>Hello ～ world ${"x".repeat(300)}</title>`,
      3,
    );
    expect(await extractTitle(stream)).toBe(
      `Hello ～ world ${"x".repeat(300)}`.slice(0, 200),
    );
  });

  it("stops reading once the title has been found", async () => {
    const chunk = 65536;
    const { stream, stats } = source(
      `<title>Found</title>${"a".repeat(3 * LIMIT)}`,
      chunk,
    );
    const output = observeRewriterOutput();
    expect(await extractTitle(stream)).toBe("Found");
    expect(stats.pulled).toBeLessThanOrEqual(2 * chunk);
    // Whether cancelling the rewriter's output cancels its input is not
    // documented, and the result does not depend on it.
    expect(output.cancelled).toBe(true);
  });

  describe("the first 1 MiB", () => {
    it.each([65536, 100_000])(
      "does not use a title that starts after it, reading at most one more chunk of %i bytes",
      async (chunk) => {
        const counted = countRewriterInput();
        const { stream, stats } = source(
          `${"a".repeat(LIMIT)}<title>Late</title>${"a".repeat(LIMIT)}`,
          chunk,
        );
        expect(await extractTitle(stream)).toBeNull();
        expect(counted.bytes).toBeLessThanOrEqual(LIMIT);
        expect(stats.pulled).toBeLessThanOrEqual(LIMIT + chunk);
        expect(stats.cancelled).toBe(true);
      },
    );

    it("ends a title that is not closed within it at the limit", async () => {
      const { stream } = source(
        `${"a".repeat(LIMIT - 10)}<title>abcdefghijk</title>`,
        100_000,
      );
      expect(await extractTitle(stream)).toBe("abc");
    });

    it("uses a title whose end tag ends exactly at the limit", async () => {
      const title = "<title>Exact</title>";
      const { stream } = source(
        `${"a".repeat(LIMIT - title.length)}${title}${"a".repeat(1000)}`,
        100_000,
      );
      expect(await extractTitle(stream)).toBe("Exact");
    });

    it("passes at most 1 MiB of a larger document without a title to the rewriter", async () => {
      const chunk = 100_000;
      const counted = countRewriterInput();
      const { stream, stats } = source("a".repeat(3 * LIMIT), chunk);
      expect(await extractTitle(stream)).toBeNull();
      expect(counted.bytes).toBeLessThanOrEqual(LIMIT);
      expect(stats.pulled).toBeLessThanOrEqual(LIMIT + chunk);
      expect(stats.cancelled).toBe(true);
    });
  });
});
