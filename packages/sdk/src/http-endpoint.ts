/** Normalize an HTTP base URL before any client credentials are attached. */
export function normalizeHttpEndpoint(endpoint: string): string {
  if (typeof endpoint !== "string" || !endpoint || endpoint.length > 4096 || endpoint.trim() !== endpoint
    || !/^https?:\/\//i.test(endpoint) || /[\\\u0000-\u0020\u007f]/.test(endpoint)) throw new Error();
  const url = new URL(endpoint);
  if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password
    || url.href.includes("?") || url.href.includes("#") || /^https?:\/\/[^/]*@/i.test(endpoint)) throw new Error();
  return url.href.replace(/\/+$/, "");
}

export function isLoopbackHttpEndpoint(endpoint: string): boolean {
  return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(endpoint).hostname);
}

export function isWorkspaceSessionCookie(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 16 * 1024 || /[^\x20-\x7E]/.test(value)) return false;
  const names = new Set<string>();
  for (const pair of value.split(/; */)) {
    const name = /^([A-Za-z0-9_.-]+)=[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]+$/.exec(pair)?.[1];
    if (!name || names.has(name)) return false;
    names.add(name);
  }
  return true;
}
