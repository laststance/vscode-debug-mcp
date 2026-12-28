import path from "node:path";

/**
 * Lists the paths a source file can have in webpack's module URLs, such as
 * `webpack-internal:///(app-pages-browser)/./app/detail/page.tsx`.
 * {@link WebpackEntryBreakpoints} calls it to find the module of a file with breakpoints.
 *
 * webpack writes the path relative to its `context`. That is `webRoot`, or a folder below it when
 * `webRoot` is the root of a monorepo, so every folder down to the file gives one path.
 *
 * @param webRoot - `webRoot` of the debug configuration.
 * @param filePath - Absolute path of the source file.
 * @returns
 * - one path per possible `context`, each with the `./` that webpack writes
 * - a single path with `../` when the file is outside `webRoot`
 * @example
 * listWebpackModulePaths("/repo", "/repo/web/app/page.tsx")
 * // => ["/./web/app/page.tsx", "/./app/page.tsx", "/./page.tsx"]
 * listWebpackModulePaths("/repo/web", "/repo/ui/button.tsx") // => ["/../ui/button.tsx"]
 */
export function listWebpackModulePaths(webRoot: string, filePath: string): string[] {
  const segments = path.relative(webRoot, filePath).split(path.sep);
  if (segments[0] === "..") return [`/${segments.join("/")}`];
  return segments.map((_segment, depth) => `/./${segments.slice(depth).join("/")}`);
}
