/**
 * Whether a request may change state on behalf of the session it carries.
 * GET and HEAD always may. Any other method needs Sec-Fetch-Site:
 * same-origin, or, when the browser sends no Sec-Fetch-Site, an Origin equal
 * to the origin of the request URL. A request with neither header is refused.
 */
export function isSameOriginRequest(request: Request): boolean {
  if (request.method === "GET" || request.method === "HEAD") {
    return true;
  }
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  if (fetchSite !== null) {
    // Sec-Fetch-Site is set by the browser, so it wins over a matching Origin.
    return fetchSite === "same-origin";
  }
  const origin = request.headers.get("Origin");
  return origin !== null && origin === new URL(request.url).origin;
}
