/**
 * A URL with every trailing slash removed, so a path can be appended to it.
 *
 * @param url - The URL to trim.
 * @returns `url` without its trailing slashes.
 */
export function trimTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") end--;
  return url.slice(0, end);
}
