import { describe, expect, it } from "vitest";
import { normalizeServerUrl } from "../src/server-url";

describe("normalizeServerUrl", () => {
  it("accepts https and trims trailing slashes", () => {
    expect(normalizeServerUrl(" https://sync.example.com/ ")).toBe("https://sync.example.com");
    expect(normalizeServerUrl("https://example.com/tessera/")).toBe("https://example.com/tessera");
    expect(normalizeServerUrl("sync.example.com")).toBe("https://sync.example.com");
  });

  it("allows plain http only on this machine and private networks", () => {
    for (const ok of ["http://localhost:8484", "http://127.0.0.1:8484", "http://10.0.2.2:8484", "http://192.168.1.20", "http://10.1.2.3", "http://172.16.0.5", "http://172.31.255.1", "http://[::1]:8484", "http://nas.local"]) {
      expect(normalizeServerUrl(ok), ok).toBe(ok.replace(/\/$/, ""));
    }
    for (const bad of ["http://sync.example.com", "http://8.8.8.8", "http://172.32.0.1", "http://11.0.0.1"]) {
      expect(() => normalizeServerUrl(bad), bad).toThrow(/https/);
    }
  });

  it("allows plain http to shared address space, unique local and link-local IPv6 addresses", () => {
    for (const ok of ["http://100.64.0.1:8484", "http://100.127.255.254", "http://100.100.1.2", "http://[fc00::1]:8484", "http://[fd12:3456::7]", "http://[fe80::1]", "http://[febf::abcd]:8484"]) {
      expect(normalizeServerUrl(ok), ok).toBe(ok.replace(/\/$/, ""));
    }
    for (const bad of ["http://100.63.255.255", "http://100.128.0.1", "http://[fe00::1]", "http://[fec0::1]", "http://[fb00::1]", "http://[2001:db8::1]"]) {
      expect(() => normalizeServerUrl(bad), bad).toThrow(/https/);
    }
  });

  it("tailscale addresses allow http", () => {
    // Tailscale gives devices 100.64.0.0/10 and fd7a:115c:a1e0::/48 addresses.
    for (const ok of ["http://100.64.0.0:8484", "http://100.101.102.103:8484", "http://100.127.255.255", "http://[fd7a:115c:a1e0::1]:8484", "http://[fd7a:115c:a1e0:ab12:4843:cd96:6258:b240]"]) {
      expect(normalizeServerUrl(ok), ok).toBe(ok.replace(/\/$/, ""));
    }
    for (const bad of ["http://100.63.255.255", "http://100.128.0.0", "http://101.64.0.1"]) {
      expect(() => normalizeServerUrl(bad), bad).toThrow(/https/);
    }
  });

  it("rejects other schemes and junk", () => {
    expect(() => normalizeServerUrl("ftp://x.example")).toThrow();
    expect(() => normalizeServerUrl("")).toThrow();
    expect(() => normalizeServerUrl("https://")).toThrow();
  });
});
