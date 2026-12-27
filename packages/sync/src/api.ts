// HTTP and WebSocket client for the sync server.

import { b64u, type KdfParams } from "./crypto";
import type {
  AcceptInviteRequest,
  AdminSettings,
  AdminSettingsPatch,
  AdminStats,
  AdminUser,
  AdminUserPatch,
  AppendEpochRequest,
  AppendMembershipRequest,
  ChangeInput,
  ChangesResponse,
  CommitResult,
  CreateInviteRequest,
  CreateVaultRequest,
  DeletedFile,
  DeletePreview,
  DeviceInfo,
  DeviceInput,
  HousekeepingPreview,
  HousekeepingReport,
  InviteInfo,
  InviteSummary,
  KeyChangeRequest,
  KeyringBlob,
  KeysResponse,
  LoginResponse,
  Me,
  MemberInfo,
  NewSignupCode,
  NextKeyRequest,
  PasswordRequest,
  PostKeyChangeRequest,
  PutGrantRequest,
  RecoverFinishRequest,
  RecoverStartResponse,
  RecoveryReplaceRequest,
  RemoteChange,
  ReplaceKeysRequest,
  SecretsResponse,
  SignupCodeInfo,
  SignupRequest,
  SignupResponse,
  VaultSummary,
} from "./protocol";

/** A failed request. `code` is the server's error code, or "network" when
 * the server could not be reached. */
export class SyncApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`Sync server error ${status} ${code}`);
    this.name = "SyncApiError";
  }
}

export type SocketState = "open" | "closed" | "revoked";

const enc = encodeURIComponent;

/** How long a JSON request may take, body included, before it counts as
 * the server being unreachable. */
const JSON_TIMEOUT_MS = 30_000;
/** A blob upload gets at least this long, more for a large blob... */
const UPLOAD_MIN_MS = 10 * 60_000;
/** ...as at this slowest speed the upload is still waited for. */
const UPLOAD_MIN_BYTES_PER_S = 64 * 1024;
/** A blob download has no total limit, only one on silence: it gives up
 * when no data arrived for this long. */
const DOWNLOAD_IDLE_MS = 2 * 60_000;

/** The time given to upload `bytes`. */
const uploadTimeout = (bytes: number) => Math.max(UPLOAD_MIN_MS, Math.ceil((bytes / UPLOAD_MIN_BYTES_PER_S) * 1000));

/** Failed socket upgrades in a row before the session is checked. */
const UPGRADE_FAILURES_BEFORE_CHECK = 3;
/** A socket that stayed open this long was logged in: the next reconnect
 * starts from the shortest delay again. */
const SOCKET_SETTLED_MS = 10_000;

interface RequestOptions {
  body?: unknown;
  raw?: Uint8Array;
  /** The whole request's limit (30 s by default). */
  timeoutMs?: number;
  /** Instead of a total limit: the most time with nothing arriving, counted
   * again each time `read` reports data. */
  idleMs?: number;
}

/** Read a body to its end, calling `progress` for every piece. */
async function readAll(res: Response, progress: () => void): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    size += value.byteLength;
    progress();
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

export class SyncApi {
  token: string | null = null;
  readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(baseUrl: string, fetchImpl?: typeof fetch) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.fetchImpl = fetchImpl ?? ((...args) => fetch(...args));
  }

  /** Send a request and read its answer with `read`, all within the
   * timeout (30 s, `timeoutMs`, or `idleMs` of silence, which `read` resets
   * through its `progress` argument); running out of it is a network
   * error. */
  private async request<T>(
    method: string,
    path: string,
    read: (res: Response, progress: () => void) => Promise<T>,
    opts: RequestOptions = {},
  ): Promise<T> {
    const headers: Record<string, string> = {};
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    let payload: BodyInit | undefined;
    if (opts.raw) {
      headers["Content-Type"] = "application/octet-stream";
      payload = opts.raw as unknown as BodyInit;
    } else if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(opts.body);
    }
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => abort.abort(), ms);
    };
    arm(opts.idleMs ?? opts.timeoutMs ?? JSON_TIMEOUT_MS);
    const progress = () => {
      if (opts.idleMs !== undefined) arm(opts.idleMs);
    };
    try {
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.baseUrl}/api/v1${path}`, { method, headers, body: payload, signal: abort.signal });
      } catch {
        throw new SyncApiError(0, "network");
      }
      if (!res.ok) {
        let code = "http_" + res.status;
        try {
          const j = (await res.json()) as { error?: string };
          if (j.error) code = j.error;
        } catch {
          // not JSON
        }
        throw new SyncApiError(res.status, code);
      }
      try {
        return await read(res, progress);
      } catch (e) {
        // Timed out, or the connection broke while the body arrived.
        if (abort.signal.aborted || e instanceof TypeError) throw new SyncApiError(0, "network");
        throw e;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private json<T>(method: string, path: string, body?: unknown): Promise<T> {
    return this.request(method, path, (res) => res.json() as Promise<T>, { body });
  }

  private empty(method: string, path: string, body?: unknown): Promise<void> {
    return this.request(method, path, async () => {}, { body });
  }

  /** No session needed. `generation`: the server generation, replaced by
   * each restore from a backup (absent from servers before milestone 3b). */
  health(): Promise<{ ok: boolean; version: string; maxFileMB?: number; generation?: string }> {
    return this.json("GET", "/health");
  }

  prelogin(email: string): Promise<{ kdfSalt: string; kdf: KdfParams }> {
    return this.json("POST", "/auth/prelogin", { email });
  }

  async signup(req: SignupRequest): Promise<SignupResponse> {
    const res = await this.json<SignupResponse>("POST", "/auth/signup", req);
    this.token = res.token;
    return res;
  }

  async login(email: string, authKey: Uint8Array, device: DeviceInput): Promise<LoginResponse> {
    const res = await this.json<LoginResponse>("POST", "/auth/login", { email, authKey: b64u(authKey), device });
    this.token = res.token;
    return res;
  }

  async logout(): Promise<void> {
    await this.empty("POST", "/auth/logout");
    this.token = null;
  }

  changePassword(req: PasswordRequest): Promise<void> {
    return this.empty("POST", "/auth/password", req);
  }

  /** The account's wrapped next and previous keys; needs the password. */
  secrets(authKey: Uint8Array): Promise<SecretsResponse> {
    return this.json("POST", "/auth/secrets", { authKey: b64u(authKey) });
  }

  /** Register a first next key; 409 `already_set` when there is one. */
  setNextKey(body: NextKeyRequest): Promise<void> {
    return this.empty("POST", "/auth/next-key", body);
  }

  /** Replace every account key and the password; signs out other devices. */
  replaceKeys(body: ReplaceKeysRequest): Promise<void> {
    return this.empty("POST", "/auth/keys", body);
  }

  /** Start a password reset with the recovery words' `recoveryAuth`; no
   * session needed. Wrong words and unknown emails both answer 401
   * `bad_credentials`. */
  recoverStart(email: string, recoveryAuth: Uint8Array): Promise<RecoverStartResponse> {
    return this.json("POST", "/auth/recover/start", { email, recoveryAuth: b64u(recoveryAuth) });
  }

  /** Store the new password's keys; signs out every session of the account. */
  recoverFinish(body: RecoverFinishRequest): Promise<void> {
    return this.empty("POST", "/auth/recover/finish", body);
  }

  me(): Promise<Me> {
    return this.json("GET", "/me");
  }

  /** Record that the user saved the recovery words `recoveryAuth` comes
   * from. 409 `recovery_changed` when they are not the account's current
   * words (a typo, or new words made elsewhere); 429 `rate_limited`. */
  recoveryConfirm(recoveryAuth: Uint8Array): Promise<void> {
    return this.empty("POST", "/auth/recovery/confirm", { recoveryAuth: b64u(recoveryAuth) });
  }

  /** Replace every recovery copy, so the old words stop working; needs the
   * password. The new words count as not saved yet. */
  recoveryReplace(body: RecoveryReplaceRequest): Promise<void> {
    return this.empty("POST", "/auth/recovery/replace", body);
  }

  devices(): Promise<DeviceInfo[]> {
    return this.json("GET", "/devices");
  }

  deleteDevice(id: string): Promise<void> {
    return this.empty("DELETE", `/devices/${encodeURIComponent(id)}`);
  }

  vaults(): Promise<VaultSummary[]> {
    return this.json("GET", "/vaults");
  }

  createVault(req: CreateVaultRequest): Promise<{ id: string }> {
    return this.json("POST", "/vaults", req);
  }

  keys(vaultId: string): Promise<KeysResponse> {
    return this.json("GET", `/vaults/${vaultId}/keys`);
  }

  putBlob(vaultId: string, blobId: string, bytes: Uint8Array): Promise<number> {
    return this.request(
      "PUT",
      `/vaults/${vaultId}/blobs/${blobId}`,
      async (res) => ((await res.json()) as { size: number }).size,
      { raw: bytes, timeoutMs: uploadTimeout(bytes.byteLength) },
    );
  }

  getBlob(vaultId: string, blobId: string): Promise<Uint8Array> {
    return this.request("GET", `/vaults/${vaultId}/blobs/${blobId}`, readAll, { idleMs: DOWNLOAD_IDLE_MS });
  }

  async commit(vaultId: string, changes: ChangeInput[]): Promise<CommitResult[]> {
    const res = await this.json<{ results: CommitResult[] }>("POST", `/vaults/${vaultId}/commit`, { changes });
    return res.results;
  }

  /** `sinceGeneration`: the server generation the caller last synced
   * with; the answer's `restores` lists every restore after it. */
  changes(vaultId: string, since: number, limit = 500, sinceGeneration?: string): Promise<ChangesResponse> {
    const gen = sinceGeneration !== undefined ? `&since_generation=${enc(sinceGeneration)}` : "";
    return this.json("GET", `/vaults/${vaultId}/changes?since=${since}&limit=${limit}${gen}`);
  }

  /** Append the next owner-signed membership record. */
  appendMembership(vaultId: string, req: AppendMembershipRequest): Promise<void> {
    return this.empty("POST", `/vaults/${enc(vaultId)}/membership`, req);
  }

  /** Append the next owner-signed epoch with its envelopes. */
  appendEpoch(vaultId: string, req: AppendEpochRequest): Promise<void> {
    return this.empty("POST", `/vaults/${enc(vaultId)}/epochs`, req);
  }

  /** Store an owner-signed grant and the member's envelopes it covers. */
  putGrant(vaultId: string, req: PutGrantRequest): Promise<void> {
    return this.empty("POST", `/vaults/${enc(vaultId)}/grants`, req);
  }

  /** The server's view of the members. Not verified: use the chain. */
  members(vaultId: string): Promise<MemberInfo[]> {
    return this.json("GET", `/vaults/${enc(vaultId)}/members`);
  }

  createInvite(vaultId: string, req: CreateInviteRequest): Promise<void> {
    return this.empty("POST", `/vaults/${enc(vaultId)}/invites`, req);
  }

  listInvites(vaultId: string): Promise<InviteSummary[]> {
    return this.json("GET", `/vaults/${enc(vaultId)}/invites`);
  }

  /** Revoke an invite. The server deletes an invite itself once its member
   * is added, so a 404 here can mean the work is already done. */
  deleteInvite(vaultId: string, inviteId: string): Promise<void> {
    return this.empty("DELETE", `/vaults/${enc(vaultId)}/invites/${enc(inviteId)}`);
  }

  getInvite(inviteId: string): Promise<InviteInfo> {
    return this.json("GET", `/invites/${enc(inviteId)}`);
  }

  acceptInvite(inviteId: string, req: AcceptInviteRequest): Promise<void> {
    return this.empty("POST", `/invites/${enc(inviteId)}/accept`, req);
  }

  /** The members' pending key changes, oldest first (owner only). */
  keyChanges(vaultId: string): Promise<KeyChangeRequest[]> {
    return this.json("GET", `/vaults/${enc(vaultId)}/key-changes`);
  }

  /** Ask the owner to record a key change; replaces any earlier request. */
  postKeyChange(vaultId: string, body: PostKeyChangeRequest): Promise<void> {
    return this.empty("POST", `/vaults/${enc(vaultId)}/key-changes`, body);
  }

  deleteKeyChange(vaultId: string, userId: string): Promise<void> {
    return this.empty("DELETE", `/vaults/${enc(vaultId)}/key-changes/${enc(userId)}`);
  }

  getKeyring(): Promise<KeyringBlob> {
    return this.json("GET", "/me/keyring");
  }

  /** Store the keyring as version `baseVersion + 1`; 409 `stale` when
   * `baseVersion` is not the current version. */
  putKeyring(baseVersion: number, data: string): Promise<KeyringBlob> {
    return this.json("PUT", "/me/keyring", { baseVersion, data });
  }

  /** A file's kept versions, oldest first; empty for an unknown file. */
  versions(vaultId: string, fileId: string): Promise<RemoteChange[]> {
    return this.json("GET", `/vaults/${enc(vaultId)}/files/${enc(fileId)}/versions`);
  }

  /** Files whose current version is a deletion. */
  deleted(vaultId: string): Promise<DeletedFile[]> {
    return this.json("GET", `/vaults/${enc(vaultId)}/deleted`);
  }

  // ----- admin: enabled admins only, 403 `forbidden` for anyone else -----

  /** Every account, oldest first. */
  adminUsers(): Promise<AdminUser[]> {
    return this.json("GET", "/admin/users");
  }

  /** Disable or enable an account, set its quota, or make it an admin;
   * answers the updated account. 409 `self` or `last_admin` when refused. */
  adminUpdateUser(id: string, patch: AdminUserPatch): Promise<AdminUser> {
    return this.json("PATCH", `/admin/users/${enc(id)}`, patch);
  }

  adminSettings(): Promise<AdminSettings> {
    return this.json("GET", "/admin/settings");
  }

  /** Null hands a setting back to the environment. */
  adminUpdateSettings(patch: AdminSettingsPatch): Promise<AdminSettings> {
    return this.json("PATCH", "/admin/settings", patch);
  }

  /** Newest first. */
  adminSignupCodes(): Promise<SignupCodeInfo[]> {
    return this.json("GET", "/admin/signup-codes");
  }

  /** A code valid for `days` (1 to 30; 7 when left out). The code itself is
   * only in this answer. */
  adminCreateSignupCode(note?: string, days?: number): Promise<NewSignupCode> {
    return this.json("POST", "/admin/signup-codes", { ...(note !== undefined && { note }), ...(days !== undefined && { days }) });
  }

  adminDeleteSignupCode(id: string): Promise<void> {
    return this.empty("DELETE", `/admin/signup-codes/${enc(id)}`);
  }

  adminStats(): Promise<AdminStats> {
    return this.json("GET", "/admin/stats");
  }

  /** Run housekeeping now; answers its report. */
  adminHousekeeping(): Promise<HousekeepingReport> {
    return this.json("POST", "/admin/housekeeping");
  }

  /** What the next clean-up would remove with these periods in effect
   * (the current ones for a period left out). */
  adminHousekeepingPreview(periods: { retentionDays?: number; deletedRetentionDays?: number } = {}): Promise<HousekeepingPreview> {
    const q = new URLSearchParams();
    if (periods.retentionDays !== undefined) q.set("retentionDays", String(periods.retentionDays));
    if (periods.deletedRetentionDays !== undefined) q.set("deletedRetentionDays", String(periods.deletedRetentionDays));
    const query = q.toString();
    return this.json("GET", `/admin/housekeeping/preview${query ? `?${query}` : ""}`);
  }

  /** What deleting the account would remove. */
  deletePreview(id: string): Promise<DeletePreview> {
    return this.json("GET", `/admin/users/${enc(id)}/delete-preview`);
  }

  /** Delete an account, its sessions and devices, and the vaults it owns;
   * `confirmEmail` must be its email. 409 `self` for the caller's own. */
  deleteUser(id: string, confirmEmail: string): Promise<void> {
    return this.empty("DELETE", `/admin/users/${enc(id)}`, { confirmEmail });
  }

  /** Open the push socket and keep it open (reconnecting with backoff up to
   * 30 s) until the returned function is called. A notice with an `event`
   * (such as "invite-accepted") passes it on; its seq is the vault's head.
   * The first message logs the socket in, so the token is never in the URL.
   * A revoked session stops reconnecting: closed by the server with 4001,
   * or, after three failed upgrades in a row, `checkSession` answering
   * false. */
  subscribe(
    vaultIds: string[],
    onSeq: (vaultId: string, seq: number, event?: string) => void,
    onState: (state: SocketState) => void = () => {},
    opts: { checkSession?: () => Promise<boolean> } = {},
  ): () => void {
    let stopped = false;
    let socket: WebSocket | null = null;
    let delay = 500;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const wsUrl = this.baseUrl.replace(/^http/, "ws") + "/api/v1/ws";
    const token = this.token ?? "";
    const revoked = () => {
      stopped = true;
      onState("revoked");
    };
    const retry = () => {
      if (stopped) return;
      timer = setTimeout(connect, delay);
      delay = Math.min(delay * 2, 30_000);
    };
    const connect = () => {
      if (stopped) return;
      const ws = new WebSocket(wsUrl);
      socket = ws;
      let openedAt: number | null = null;
      ws.onopen = () => {
        openedAt = Date.now();
        failures = 0;
        ws.send(JSON.stringify({ auth: token }));
        ws.send(JSON.stringify({ subscribe: vaultIds }));
        onState("open");
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as { vaultId: string; seq: number; event?: unknown };
          if (typeof msg.event === "string") onSeq(msg.vaultId, msg.seq, msg.event);
          else onSeq(msg.vaultId, msg.seq);
        } catch {
          // ignore malformed notices
        }
      };
      ws.onclose = (ev) => {
        if (socket !== ws) return;
        socket = null;
        if (stopped) return;
        if (ev.code === 4001) {
          revoked();
          return;
        }
        onState("closed");
        if (openedAt !== null && Date.now() - openedAt >= SOCKET_SETTLED_MS) delay = 500;
        if (openedAt === null && ++failures >= UPGRADE_FAILURES_BEFORE_CHECK && opts.checkSession) {
          failures = 0;
          opts.checkSession().then(
            (ok) => (ok ? retry() : stopped || revoked()),
            () => retry(),
          );
          return;
        }
        retry();
      };
      ws.onerror = () => {
        // onclose follows
      };
    };
    connect();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      const ws = socket;
      socket = null;
      ws?.close();
    };
  }
}
