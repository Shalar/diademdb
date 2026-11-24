/** Returns `url` with some of its parts replaced. Keeps the scheme and everything else. */
export function withUrlParts(
  url: string,
  parts: { readonly password?: string; readonly host?: string; readonly port?: number; readonly database?: string; readonly search?: string },
): string {
  const parsed = new URL(url);
  if (parts.password !== undefined) {
    parsed.password = encodeURIComponent(parts.password);
  }
  if (parts.host !== undefined) {
    parsed.hostname = parts.host;
  }
  if (parts.port !== undefined) {
    parsed.port = String(parts.port);
  }
  if (parts.database !== undefined) {
    parsed.pathname = `/${parts.database}`;
  }
  if (parts.search !== undefined) {
    parsed.search = parts.search;
  }
  return parsed.href;
}

/** A short random suffix for unique database and table names. */
export function uniqueSuffix(): string {
  return Math.random().toString(36).slice(2, 10);
}
