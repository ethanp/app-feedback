// How a program on this machine calls server.mjs.
//
//   FEEDBACK_URLS        where the service answers, most preferred first, such
//                        as "http://server.lan:3005 http://server.vpn:3005"
//   FEEDBACK_PASSWORD    the service's password
const routeTimeoutMs = 2_000;
const requestTimeoutMs = 30_000;

export function requireEnv(name) {
  const value = process.env[name]?.trim();
  if (value) return value;
  console.error(`Set ${name}. See the README.`);
  process.exit(1);
}

/** Returns `request(method, path, body)`, which throws what the service answered on failure. */
export function feedbackClient({ urls, password }) {
  const baseUrls = urls.split(/\s+/);

  /** The first URL that answers. Asked on every call: a laptop changes networks. */
  async function reachableBaseUrl() {
    for (const baseUrl of baseUrls) {
      try {
        const health = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(routeTimeoutMs) });
        if (health.ok) return baseUrl;
      } catch {}
    }
    throw new Error('The feedback service did not answer at any of its addresses.');
  }

  return async function request(method, path, body) {
    const response = await fetch(`${await reachableBaseUrl()}${path}`, {
      method,
      headers: { Authorization: `Bearer ${password}` },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    if (!response.ok) throw new Error((await response.json()).error);
    return response;
  };
}
