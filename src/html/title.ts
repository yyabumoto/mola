/** How much of the start of index.html is read for its title. */
export const TITLE_SCAN_LIMIT_BYTES = 1024 * 1024;

/** The length limit of an artifact title, in code points (api.md, Text fields). */
const TITLE_MAX_LENGTH = 200;

const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml";

/**
 * The text of the first HTML <title> within the first TITLE_SCAN_LIMIT_BYTES
 * bytes, with character references replaced, control characters and runs of
 * whitespace replaced by one space, trimmed and cut to the title's length
 * limit. Null when there is no such element or its text is empty.
 */
export async function extractTitle(
  html: ReadableStream | ArrayBuffer | string,
): Promise<string | null> {
  const source =
    html instanceof ReadableStream
      ? html
      : (new Response(html).body as ReadableStream);

  let templateDepth = 0;
  // Changed by the handlers while the output is read.
  let state = "searching" as "searching" | "reading" | "done";
  let text = "";
  const rewriter = new HTMLRewriter()
    // The content of a <template> is not part of the document, so a title
    // inside it is not the document's title.
    .on("template", {
      element(element) {
        templateDepth++;
        element.onEndTag(() => {
          templateDepth--;
        });
      },
    })
    .on("title", {
      // The target is chosen here rather than in text(), which is not called
      // for an empty <title>: an empty first title means no title.
      element(element) {
        if (
          state !== "searching" ||
          templateDepth > 0 ||
          element.namespaceURI !== HTML_NAMESPACE
        ) {
          return;
        }
        state = "reading";
        // A title that is not closed ends with the input.
        element.onEndTag(() => {
          state = "done";
        });
      },
      text(chunk) {
        if (state === "reading") {
          text += chunk.text;
        }
      },
    });

  // charset=utf-8 makes the rewriter read the bytes as UTF-8 whatever a
  // <meta charset> says, as files of a bundle are UTF-8 (overview.md).
  const transformed = rewriter.transform(
    new Response(source.pipeThrough(limitBytes(TITLE_SCAN_LIMIT_BYTES)), {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    }),
  );
  const reader = (transformed.body as ReadableStream).getReader();
  try {
    while (state !== "done") {
      const { done } = await reader.read();
      if (done) {
        break;
      }
    }
  } finally {
    await reader.cancel();
  }
  return normalizeTitle(text);
}

/**
 * Passes the first limit bytes and then ends the stream. terminate() makes
 * pipeThrough cancel the source, so the rest is not read.
 */
function limitBytes(limit: number): TransformStream<BufferSource, Uint8Array> {
  let passed = 0;
  return new TransformStream({
    transform(chunk, controller) {
      const bytes = ArrayBuffer.isView(chunk)
        ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
        : new Uint8Array(chunk);
      const remaining = limit - passed;
      if (bytes.byteLength < remaining) {
        passed += bytes.byteLength;
        controller.enqueue(bytes);
        return;
      }
      passed = limit;
      controller.enqueue(bytes.subarray(0, remaining));
      controller.terminate();
    },
  });
}

const NAMED_REFERENCES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

// HTMLRewriter passes the text of a title as written, with its character
// references. Only numeric references and these named ones are replaced;
// the full table of named references would be a library of its own.
const CHARACTER_REFERENCE =
  /&(?:#([0-9]+)|#[xX]([0-9a-fA-F]+)|(amp|lt|gt|quot|apos|nbsp));/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this replaces.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/gu;

function decodeReference(
  _: string,
  decimal: string | undefined,
  hexadecimal: string | undefined,
  name: string | undefined,
): string {
  if (name !== undefined) {
    return NAMED_REFERENCES[name];
  }
  const code =
    decimal !== undefined
      ? Number(decimal)
      : Number.parseInt(hexadecimal as string, 16);
  // As the HTML parser does for these values.
  if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
    return "�";
  }
  return String.fromCodePoint(code);
}

function normalizeTitle(raw: string): string | null {
  const collapsed = raw
    .replace(CHARACTER_REFERENCE, decodeReference)
    .replace(CONTROL, " ")
    .replace(/\s+/gu, " ")
    .trim();
  const title = [...collapsed].slice(0, TITLE_MAX_LENGTH).join("").trimEnd();
  return title === "" ? null : title;
}
