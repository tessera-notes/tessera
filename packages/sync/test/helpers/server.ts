// Starts a real tessera-server for tests: built once per test file with
// `go build` (the Go build cache makes repeats fast), run on a free port with
// a temporary data directory.

import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const serverDir = process.env.TESSERA_SERVER_DIR ?? resolve(here, "../../../../../tessera-server");
let binary: string | null = null;

function build(): string {
  if (binary) return binary;
  const out = join(mkdtempSync(join(tmpdir(), "tessera-server-bin-")), "tessera-server");
  execFileSync("go", ["build", "-o", out, "./cmd/tessera-server"], { cwd: serverDir, stdio: "pipe" });
  binary = out;
  return out;
}

function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = createServer();
    s.once("error", fail);
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      s.close(() => ok(typeof addr === "object" && addr ? addr.port : 0));
    });
  });
}

export interface TestServer {
  url: string;
  setupCode: string;
  port: number;
  dataDir: string;
  stop(): Promise<void>;
  /** Start the same server again (same port and data) after stop().
   * `kill`: end the running process with SIGKILL, as a crash would,
   * instead of letting it shut down. */
  restart(opts?: { kill?: boolean }): Promise<void>;
  /** Copy the database with `tessera-server backup` while the server runs,
   * and then the blobs folder, as the backup command asks; returns the
   * database copy's path. */
  backup(): Promise<string>;
  /** Stop the server, put `file` back with `tessera-server restore` (which
   * signs every session out) and the blobs folder copied with it on top of
   * the current one, as restoring both from a backup does, and start it
   * again. */
  restore(file: string): Promise<void>;
}

export async function startServer(
  opts: {
    signupMode?: string;
    maxFileMB?: number;
    port?: number;
    /** The server's test-only TESSERA_RETENTION_SECONDS: housekeeping (run
     * by an admin with `adminHousekeeping`) then prunes versions replaced
     * this many seconds ago. Unreferenced blobs still wait a day. */
    retentionSeconds?: number;
  } = {},
): Promise<TestServer> {
  const bin = build();
  const dataDir = mkdtempSync(join(tmpdir(), "tessera-server-data-"));
  const port = opts.port ?? (await freePort());
  const url = `http://127.0.0.1:${port}`;
  let child: ChildProcess | null = null;
  let setupCode = "";

  const env = {
    ...process.env,
    TESSERA_ADDR: `127.0.0.1:${port}`,
    TESSERA_DATA_DIR: dataDir,
    TESSERA_SIGNUP_MODE: opts.signupMode ?? "open",
    TESSERA_MAX_FILE_MB: String(opts.maxFileMB ?? 200),
    ...(opts.retentionSeconds !== undefined && { TESSERA_RETENTION_SECONDS: String(opts.retentionSeconds) }),
  };
  const launch = async () => {
    const proc = spawn(bin, [], { env, stdio: ["ignore", "pipe", "pipe"] });
    child = proc;
    let log = "";
    proc.stdout!.on("data", (d: Buffer) => {
      log += d.toString();
      const m = /Setup code: ([A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4})/.exec(log);
      if (m) setupCode = m[1]!;
    });
    proc.stderr!.on("data", (d: Buffer) => (log += d.toString()));
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        const res = await fetch(`${url}/api/v1/health`);
        if (res.ok) break;
      } catch {
        // not up yet
      }
      if (proc.exitCode !== null || Date.now() > deadline) throw new Error(`tessera-server did not start:\n${log}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  const stopChild = (signal: NodeJS.Signals = "SIGTERM") =>
    new Promise<void>((ok) => {
      const c = child;
      child = null;
      if (!c || c.exitCode !== null) return ok();
      c.once("exit", () => ok());
      c.kill(signal);
    });

  await launch();
  const backups: string[] = [];
  process.once("exit", () => {
    rmSync(dataDir, { recursive: true, force: true });
    for (const dir of backups) rmSync(dir, { recursive: true, force: true });
  });
  const blobsDir = join(dataDir, "blobs");
  return {
    url,
    port,
    dataDir,
    get setupCode() {
      return setupCode;
    },
    async stop() {
      await stopChild();
    },
    async restart(opts = {}) {
      await stopChild(opts.kill ? "SIGKILL" : "SIGTERM");
      await launch();
    },
    async backup() {
      const dir = mkdtempSync(join(tmpdir(), "tessera-backup-"));
      backups.push(dir);
      const file = join(dir, "tessera.db");
      execFileSync(bin, ["backup", file], { env, stdio: "pipe" });
      if (existsSync(blobsDir)) cpSync(blobsDir, join(dir, "blobs"), { recursive: true });
      return file;
    },
    async restore(file: string) {
      await stopChild();
      // One restore at a time per data folder: the kept database from an
      // earlier restore would refuse the next.
      const before = join(dataDir, "tessera.db.before-restore");
      rmSync(before, { force: true });
      rmSync(`${before}-wal`, { force: true });
      execFileSync(bin, ["restore", file], { env, stdio: "pipe" });
      const blobs = join(dirname(file), "blobs");
      if (existsSync(blobs)) cpSync(blobs, blobsDir, { recursive: true });
      await launch();
    },
  };
}
