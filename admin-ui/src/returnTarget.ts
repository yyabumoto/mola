export const returnToParam = "returnTo";

// The same value as the basename in routes.tsx. Importing it from there would
// make an import cycle: routes.tsx imports the screens, whose loaders import
// the API client, which imports this module.
export const adminPath = "/manage/";

// An origin that does not exist, so the result does not depend on where the
// admin UI runs.
const parseOrigin = "https://registry.invalid";

const signInPaths = new Set(["/manage/sign-in", "/manage/sign-in/"]);

// Control characters, the space and the backslash.
function hasRefusedCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x20 || (code >= 0x7f && code <= 0x9f) || character === "\\") {
      return true;
    }
  }
  return false;
}

// Returns the value when it is a path under /manage/ in the exact form a URL
// parser gives, otherwise /manage/.
export function safeReturnTarget(value: string | null): string {
  if (
    value === null ||
    hasRefusedCharacter(value) ||
    !value.startsWith(adminPath)
  ) {
    return adminPath;
  }
  let url: URL;
  try {
    url = new URL(value, parseOrigin);
  } catch {
    return adminPath;
  }
  if (
    url.origin !== parseOrigin ||
    url.pathname + url.search !== value ||
    url.hash !== "" ||
    // Without the basename, a path with an empty segment can start with //,
    // which React Router reads as a URL on another host.
    url.pathname.includes("//") ||
    signInPaths.has(url.pathname)
  ) {
    return adminPath;
  }
  return value;
}

// The redirect to Sign in, relative to the basename, carrying the path and
// query of the request as the return target. The fragment is not kept.
export function signInPath(request: Request): string {
  const url = new URL(request.url);
  const target = safeReturnTarget(url.pathname + url.search);
  return `/sign-in?${new URLSearchParams({ [returnToParam]: target })}`;
}

// Where to go after signing in, relative to the basename, in the same form as
// signInPath: "/" when the return target is refused.
export function readReturnTarget(searchParams: URLSearchParams): string {
  const target = safeReturnTarget(searchParams.get(returnToParam));
  return target.slice(adminPath.length - 1);
}
