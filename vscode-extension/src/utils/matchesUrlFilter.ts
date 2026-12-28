/**
 * Checks a page URL against a js-debug `urlFilter`, because js-debug applies the filter only when it attaches
 * and keeps following a page that later leaves it. {@link DebugController} calls it to pick the page to follow.
 *
 * Follows js-debug's own rules: ignores case, protocol, hash and a trailing slash; `*` matches anything.
 *
 * @param urlFilter - The `urlFilter` of the debug configuration.
 * @param pageUrl - The URL the page shows now.
 * @returns
 * - `true` when the whole URL matches the filter
 * - `false` otherwise
 * @example
 * matchesUrlFilter("http://localhost:3000/*", "http://localhost:3000/list?page=2") // => true
 * matchesUrlFilter("https://app.example/*", "https://login.app.example/") // => false
 */
export function matchesUrlFilter(urlFilter: string, pageUrl: string): boolean {
  const pattern = normalizeUrl(urlFilter)
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    // A trailing "/*" also matches the bare origin, so "host/*" accepts "host"
    .replace(/\/\*$|\*/g, ".*");
  return new RegExp(`^${pattern}$`).test(normalizeUrl(pageUrl));
}

/** Drops the URL parts that js-debug ignores when it compares. */
function normalizeUrl(url: string): string {
  return url
    .toLowerCase()
    .replace(/^[a-z][a-z\d+.-]*:\/\//, "")
    .replace(/\/?#.*$/, "")
    .replace(/\/$/, "");
}
