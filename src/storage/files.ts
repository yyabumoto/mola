const CONTENT_TYPES = new Map<string, string>([
  ["html", "text/html; charset=utf-8"],
  ["htm", "text/html; charset=utf-8"],
  ["css", "text/css; charset=utf-8"],
  ["js", "text/javascript; charset=utf-8"],
  ["mjs", "text/javascript; charset=utf-8"],
  ["json", "application/json"],
  ["txt", "text/plain; charset=utf-8"],
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["gif", "image/gif"],
  ["webp", "image/webp"],
  ["svg", "image/svg+xml"],
  ["woff2", "font/woff2"],
  ["woff", "font/woff"],
  ["ttf", "font/ttf"],
  ["otf", "font/otf"],
]);

// R2 keys are at most 1,024 bytes. The key is <artifact-id>/<version>/<path>,
// and the 20 bytes of the ID, a slash, the 16 digits of
// Number.MAX_SAFE_INTEGER and a slash leave 986 bytes for the path.
const MAX_PATH_BYTES = 986;

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this rejects.
const FORBIDDEN_CHARACTERS = /[\u0000-\u001f\u007f\\]/;

/** Content-Type the registry serves and stores for a file path, or null if the type is not allowed. */
export function contentTypeFor(path: string): string | null {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  if (dot === -1) {
    return null;
  }
  return CONTENT_TYPES.get(name.slice(dot + 1).toLowerCase()) ?? null;
}

/** Whether a path relative to a version directory is allowed as a file path. */
export function isValidFilePath(path: string): boolean {
  if (!path.isWellFormed() || FORBIDDEN_CHARACTERS.test(path)) {
    return false;
  }
  if (new TextEncoder().encode(path).length > MAX_PATH_BYTES) {
    return false;
  }
  return path
    .split("/")
    .every((segment) => segment !== "" && segment !== "." && segment !== "..");
}
