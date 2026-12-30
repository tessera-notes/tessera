// Checking GitHub for a newer Tessera. Sends nothing about the person (GitHub
// sees the IP address); never installs anything; any failure is silent.

export const RELEASES_URL = "https://api.github.com/repos/tessera-notes/tessera/releases/latest";
const RELEASE_PAGE = /^https:\/\/github\.com\/tessera-notes\/tessera\/releases\//;

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const parse = (v: string) => {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(v.trim());
  return m ? { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4]?.split(".") ?? [] } : null;
};

/** Semantic version order: negative when a is older than b. */
export function compareVersions(a: string, b: string): number {
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return 0;
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i]! - y.nums[i]!;
  // A release comes after its pre-releases.
  if (!x.pre.length || !y.pre.length) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn && Number(p) !== Number(q)) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

/** How long to wait for GitHub before giving up. */
const TIMEOUT_MS = 10_000;

/** The latest published release, or null when it cannot be read in time. */
export async function fetchLatest(
  fetchFn: Fetch,
  url = RELEASES_URL,
  timeoutMs = TIMEOUT_MS,
): Promise<{ version: string; url: string } | null> {
  try {
    const signal = AbortSignal.timeout(timeoutMs);
    const res = await fetchFn(url, { headers: { Accept: "application/vnd.github+json" }, signal });
    if (!res.ok) return null;
    const r = (await res.json()) as { tag_name?: unknown; html_url?: unknown; draft?: unknown; prerelease?: unknown };
    if (r.draft || r.prerelease || typeof r.tag_name !== "string" || typeof r.html_url !== "string") return null;
    if (!parse(r.tag_name) || !RELEASE_PAGE.test(r.html_url)) return null;
    return { version: r.tag_name.replace(/^v/, ""), url: r.html_url };
  } catch {
    return null;
  }
}

/** The latest release, when it is newer than the running version; else null. */
export async function checkForUpdate(
  fetchFn: Fetch,
  running: string,
  url = RELEASES_URL,
  timeoutMs = TIMEOUT_MS,
): Promise<{ version: string; url: string } | null> {
  const latest = await fetchLatest(fetchFn, url, timeoutMs);
  return latest && compareVersions(latest.version, running) > 0 ? latest : null;
}
