/**
 * A URL cut to its origin, for logs and error messages: an endpoint can carry
 * its access token in the userinfo, the path or the query string (Blockfrost's
 * `project_id`). A token in the host name is part of the origin and stays.
 *
 * @param url - The URL to render.
 * @returns The URL's scheme, host and port, or `<redacted URL>` when `url`
 *   does not parse or its origin is opaque, since such a string can hold a
 *   token too.
 */
export function redactUrlToOrigin(url: string): string {
  if (!URL.canParse(url)) return REDACTED_URL;
  const { origin } = new URL(url);
  return origin === "null" ? REDACTED_URL : origin;
}

const REDACTED_URL = "<redacted URL>";
