// Server addresses: HTTPS is required except on this machine and private
// networks (sync design 10).

function isPrivateHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost" || h === "::1" || h.endsWith(".local") || h.endsWith(".localhost")) return true;
  if (h.includes(":")) {
    // Unique local (fc00::/7) and link-local (fe80::/10) IPv6 addresses.
    const first = /^([0-9a-f]{1,4}):/.exec(h);
    if (!first) return false;
    const g = parseInt(first[1]!, 16);
    return (g & 0xfe00) === 0xfc00 || (g & 0xffc0) === 0xfe80;
  }
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return (
    a === 127 ||
    a === 10 ||
    (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31) ||
    // Shared address space (100.64.0.0/10), used by carrier-grade NAT and
    // by mesh VPNs such as Tailscale.
    (a === 100 && b >= 64 && b <= 127)
  );
}

/** A cleaned server address, or an Error that explains what is wrong. */
export function normalizeServerUrl(input: string): string {
  let s = input.trim();
  if (!s) throw new Error("Enter the address of your sync server.");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    throw new Error("That is not a valid server address.");
  }
  if (!url.hostname) throw new Error("That is not a valid server address.");
  if (url.protocol === "http:") {
    if (!isPrivateHost(url.hostname)) {
      throw new Error("Use an https:// address. Plain http is only allowed on this computer or your local network.");
    }
  } else if (url.protocol !== "https:") {
    throw new Error("The server address must start with https://");
  }
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
}
