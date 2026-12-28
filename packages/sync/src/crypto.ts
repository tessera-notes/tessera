// Client-side cryptography for sync (design 6.1 to 6.3a, protocol doc).
// Only libsodium primitives. The server never sees anything derived here
// except authKey, public keys, ciphertext and signatures.

import sodium from "libsodium-wrappers-sumo";
import { WORDLIST } from "./wordlist";

/** Wait for libsodium's WebAssembly to load. Safe to call many times. */
export async function sodiumReady(): Promise<void> {
  await sodium.ready;
}

export class DecryptError extends Error {
  constructor(message = "Decryption failed") {
    super(message);
    this.name = "DecryptError";
  }
}

export const KDF = { alg: "argon2id13", memKiB: 65536, ops: 3, par: 1 } as const;
export type KdfParams = { alg: string; memKiB: number; ops: number; par: number };

export interface UserKeys {
  boxPublic: Uint8Array;
  boxPrivate: Uint8Array;
  signPublic: Uint8Array;
  signPrivate: Uint8Array;
}

/** Every key-related field of the sign-up request, already encoded. */
export interface SignupKeys {
  kdfSalt: string;
  kdf: KdfParams;
  authKey: string;
  boxPublic: string;
  signPublic: string;
  encPrivateMaster: string;
  encPrivateRecovery: string;
  recoveryAuth: string;
  nextSignHash: string;
  encNextKey: string;
  encNextKeyRecovery: string;
}

/** The sign pair that becomes current at the next key replacement. It is
 * unwrapped in memory only and never written to device storage. */
export interface NextKey {
  signPublic: Uint8Array;
  signPrivate: Uint8Array;
}

const PRIVATE_KEYS_AD = "tessera-private-keys-v1";
const NEXT_KEY_AD = "tessera-next-key-v1";
const PREVIOUS_KEYS_AD = "tessera-previous-keys-v1";
const enc = new TextEncoder();

export function b64u(bytes: Uint8Array): string {
  return sodium.to_base64(bytes, sodium.base64_variants.URLSAFE_NO_PADDING);
}

export function fromB64u(s: string): Uint8Array {
  return sodium.from_base64(s, sodium.base64_variants.URLSAFE_NO_PADDING);
}

export function randomBytes(n: number): Uint8Array {
  return sodium.randombytes_buf(n);
}

/** 16 random bytes as base64url: 22 characters. */
export function randomId(): string {
  return b64u(randomBytes(16));
}

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

export function sha256(bytes: Uint8Array): Uint8Array {
  return sodium.crypto_hash_sha256(bytes);
}

/** JSON with object keys sorted and no whitespace. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

/** Argon2id13 to 64 bytes: masterKey (0..31) and authKey (32..63). */
export async function deriveAccountKeys(
  password: string,
  salt: Uint8Array,
  kdf: KdfParams = KDF,
): Promise<{ masterKey: Uint8Array; authKey: Uint8Array }> {
  await sodiumReady();
  // The server tells us these on login; never accept weaker ones (a hostile
  // server could then crack the password cheaply) or huge ones (exhausting
  // a phone's memory).
  if (kdf.alg !== "argon2id13") throw new Error(`Unsupported key derivation: ${kdf.alg}`);
  if (
    !(kdf.memKiB >= KDF.memKiB && kdf.memKiB <= 1024 * 1024) ||
    !(kdf.ops >= KDF.ops && kdf.ops <= 10) ||
    !(kdf.par >= 1 && kdf.par <= 8)
  ) {
    throw new Error("The server asked for unsafe key derivation settings");
  }
  const out = sodium.crypto_pwhash(
    64,
    password,
    salt,
    kdf.ops,
    kdf.memKiB * 1024,
    sodium.crypto_pwhash_ALG_ARGON2ID13,
  );
  return { masterKey: out.slice(0, 32), authKey: out.slice(32, 64) };
}

/** XChaCha20-Poly1305 IETF; output is nonce (24) followed by ciphertext. */
export function encrypt(key: Uint8Array, plaintext: Uint8Array, ad: string): Uint8Array {
  const nonce = randomBytes(sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
  const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(plaintext, enc.encode(ad), null, nonce, key);
  const out = new Uint8Array(nonce.length + ct.length);
  out.set(nonce);
  out.set(ct, nonce.length);
  return out;
}

export function decrypt(key: Uint8Array, data: Uint8Array, ad: string): Uint8Array {
  const n = sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES;
  if (data.length < n + sodium.crypto_aead_xchacha20poly1305_ietf_ABYTES) throw new DecryptError();
  try {
    return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
      null,
      data.subarray(n),
      enc.encode(ad),
      data.subarray(0, n),
      key,
    );
  } catch {
    throw new DecryptError();
  }
}

/** Seal a vault key to a member's X25519 public key (anonymous sealed box). */
export function seal(vaultKey: Uint8Array, boxPublic: Uint8Array): Uint8Array {
  return sodium.crypto_box_seal(vaultKey, boxPublic);
}

export function openSealed(sealed: Uint8Array, keys: UserKeys): Uint8Array {
  try {
    return sodium.crypto_box_seal_open(sealed, keys.boxPublic, keys.boxPrivate);
  } catch {
    throw new DecryptError("Could not open a sealed key");
  }
}

function signingInput(domain: string, record: object): Uint8Array {
  return enc.encode(`${domain}\n${canonicalJson(record)}`);
}

/** Ed25519 detached signature over `<domain>\n<canonical JSON>`. */
export function sign(domain: string, record: object, signPrivate: Uint8Array): Uint8Array {
  return sodium.crypto_sign_detached(signingInput(domain, record), signPrivate);
}

export function verify(domain: string, record: object, signature: Uint8Array, signPublic: Uint8Array): boolean {
  try {
    return sodium.crypto_sign_verify_detached(signature, signingInput(domain, record), signPublic);
  } catch {
    return false;
  }
}

function subkey(key: Uint8Array, label: string): Uint8Array {
  return sodium.crypto_generichash(32, enc.encode(label), key);
}

function packPrivate(keys: UserKeys): Uint8Array {
  const out = new Uint8Array(96);
  out.set(keys.boxPrivate);
  out.set(keys.signPrivate, 32);
  return out;
}

/** Rebuild all four keys from the 96-byte private blob; public keys come
 * from the private keys, never from the server. */
function unpackPrivate(blob: Uint8Array): UserKeys {
  if (blob.length !== 96) throw new DecryptError("Private key blob has the wrong size");
  const boxPrivate = blob.slice(0, 32);
  const signPrivate = blob.slice(32, 96);
  return {
    boxPrivate,
    boxPublic: sodium.crypto_scalarmult_base(boxPrivate),
    signPrivate,
    signPublic: sodium.crypto_sign_ed25519_sk_to_pk(signPrivate),
  };
}

export function unlockPrivateKeys(encPrivateMaster: Uint8Array, masterKey: Uint8Array): UserKeys {
  return unpackPrivate(decrypt(masterKey, encPrivateMaster, PRIVATE_KEYS_AD));
}

/** The key that wraps the recovery copies of the account's private keys. */
export function recoveryWrapKey(recoveryKey: Uint8Array): Uint8Array {
  return subkey(recoveryKey, "tessera-recovery-wrap-v1");
}

/** What the server checks the recovery words with (sign-up, password
 * reset). */
export function recoveryAuthKey(recoveryKey: Uint8Array): Uint8Array {
  return subkey(recoveryKey, "tessera-recovery-auth-v1");
}

export function unlockWithRecovery(encPrivateRecovery: Uint8Array, recoveryKey: Uint8Array): UserKeys {
  return unpackPrivate(decrypt(recoveryWrapKey(recoveryKey), encPrivateRecovery, PRIVATE_KEYS_AD));
}

/** What vault chains commit to: b64u SHA-256 of the next sign public key. */
export function hashNextKey(signPublic: Uint8Array): string {
  return b64u(sha256(signPublic));
}

/** AEAD over the 64-byte Ed25519 secret key. */
export function wrapNextKey(signPrivate: Uint8Array, masterKey: Uint8Array): Uint8Array {
  return encrypt(masterKey, signPrivate, NEXT_KEY_AD);
}

export function unwrapNextKey(data: Uint8Array, masterKey: Uint8Array): NextKey {
  const signPrivate = decrypt(masterKey, data, NEXT_KEY_AD);
  if (signPrivate.length !== 64) throw new DecryptError("Next key has the wrong size");
  return { signPublic: sodium.crypto_sign_ed25519_sk_to_pk(signPrivate), signPrivate };
}

/** AEAD over 96-byte entries (boxPrivate, signPrivate), oldest first. An
 * empty list is never encrypted: the field is left empty instead. */
export function wrapPreviousKeys(list: UserKeys[], key: Uint8Array): Uint8Array {
  if (list.length === 0) throw new Error("There are no previous keys to wrap");
  const blob = new Uint8Array(96 * list.length);
  list.forEach((keys, i) => blob.set(packPrivate(keys), 96 * i));
  return encrypt(key, blob, PREVIOUS_KEYS_AD);
}

export function unwrapPreviousKeys(data: Uint8Array, key: Uint8Array): UserKeys[] {
  const blob = decrypt(key, data, PREVIOUS_KEYS_AD);
  if (blob.length === 0 || blob.length % 96 !== 0) throw new DecryptError("Previous keys have the wrong size");
  return Array.from({ length: blob.length / 96 }, (_, i) => unpackPrivate(blob.subarray(96 * i, 96 * (i + 1))));
}

/** Encrypt the private keys under a new password (password change), with
 * the next key and the previous keys when the account has them. `kdf`: the
 * account's derivation settings, which a password reset keeps. */
export async function rewrapForPassword(
  keys: UserKeys,
  password: string,
  extra: { next?: NextKey; previous?: UserKeys[]; kdf?: KdfParams } = {},
): Promise<{ kdfSalt: string; authKey: string; encPrivateMaster: string; encNextKey?: string; encPreviousKeys?: string }> {
  const salt = randomBytes(16);
  const { masterKey, authKey } = await deriveAccountKeys(password, salt, extra.kdf);
  return {
    kdfSalt: b64u(salt),
    authKey: b64u(authKey),
    encPrivateMaster: b64u(encrypt(masterKey, packPrivate(keys), PRIVATE_KEYS_AD)),
    ...(extra.next ? { encNextKey: b64u(wrapNextKey(extra.next.signPrivate, masterKey)) } : {}),
    ...(extra.previous?.length ? { encPreviousKeys: b64u(wrapPreviousKeys(extra.previous, masterKey)) } : {}),
  };
}

/** A fresh next key, held in memory only. */
export async function newNextKey(): Promise<NextKey> {
  await sodiumReady();
  const pair = sodium.crypto_sign_keypair();
  return { signPublic: pair.publicKey, signPrivate: pair.privateKey };
}

/** Every key-related field of a `POST /auth/keys` request except the
 * current password's `authKey`, already encoded. */
export interface ReplacementKeys {
  newKdfSalt: string;
  newAuthKey: string;
  boxPublic: string;
  signPublic: string;
  encPrivateMaster: string;
  encPrivateRecovery: string;
  recoveryAuth: string;
  nextSignHash: string;
  encNextKey: string;
  encNextKeyRecovery: string;
  encPreviousKeys: string;
  encPreviousKeysRecovery: string;
}

/** Wrap `keys` with a fresh next key and recovery key under `password`. */
async function wrapAccount(keys: UserKeys, password: string, previous: UserKeys[]) {
  const next = await newNextKey();
  const recoveryKey = randomBytes(32);
  const recoveryWrap = recoveryWrapKey(recoveryKey);
  const wrapped = await rewrapForPassword(keys, password, { next, previous });
  return {
    next,
    recoveryWords: recoveryWordsFromKey(recoveryKey),
    fields: {
      kdfSalt: wrapped.kdfSalt,
      authKey: wrapped.authKey,
      boxPublic: b64u(keys.boxPublic),
      signPublic: b64u(keys.signPublic),
      encPrivateMaster: wrapped.encPrivateMaster,
      encPrivateRecovery: b64u(encrypt(recoveryWrap, packPrivate(keys), PRIVATE_KEYS_AD)),
      recoveryAuth: b64u(recoveryAuthKey(recoveryKey)),
      nextSignHash: hashNextKey(next.signPublic),
      encNextKey: wrapped.encNextKey!,
      encNextKeyRecovery: b64u(wrapNextKey(next.signPrivate, recoveryWrap)),
    },
    previous: {
      encPreviousKeys: wrapped.encPreviousKeys ?? "",
      encPreviousKeysRecovery: previous.length > 0 ? b64u(wrapPreviousKeys(previous, recoveryWrap)) : "",
    },
  };
}

/** New recovery words for `keys`, with a recovery copy of each key the
 * account has: the private keys always, the next key and the previous keys
 * when it has them (`POST /auth/recovery/replace`). */
export function newRecoveryCopies(
  keys: UserKeys,
  next: NextKey | undefined,
  previous: UserKeys[],
): { recoveryWords: string[]; encPrivateRecovery: string; recoveryAuth: string; encNextKeyRecovery?: string; encPreviousKeysRecovery?: string } {
  const recoveryKey = randomBytes(32);
  const wrap = recoveryWrapKey(recoveryKey);
  return {
    recoveryWords: recoveryWordsFromKey(recoveryKey),
    encPrivateRecovery: b64u(encrypt(wrap, packPrivate(keys), PRIVATE_KEYS_AD)),
    recoveryAuth: b64u(recoveryAuthKey(recoveryKey)),
    ...(next && { encNextKeyRecovery: b64u(wrapNextKey(next.signPrivate, wrap)) }),
    ...(previous.length > 0 && { encPreviousKeysRecovery: b64u(wrapPreviousKeys(previous, wrap)) }),
  };
}

/** Generate everything a new account needs (design 6.1). */
export async function newAccount(
  password: string,
): Promise<{ signup: SignupKeys; recoveryWords: string[]; keys: UserKeys; next: NextKey }> {
  await sodiumReady();
  const box = sodium.crypto_box_keypair();
  const signPair = sodium.crypto_sign_keypair();
  const keys: UserKeys = {
    boxPublic: box.publicKey,
    boxPrivate: box.privateKey,
    signPublic: signPair.publicKey,
    signPrivate: signPair.privateKey,
  };
  const { next, recoveryWords, fields } = await wrapAccount(keys, password, []);
  return { signup: { ...fields, kdf: { ...KDF } }, recoveryWords, keys, next };
}

/** The keys of a key replacement: a new box pair, `sign` (the committed
 * next key) as the sign pair, a fresh next key and a fresh recovery key,
 * with `previous` (oldest first, never empty) wrapped under the new
 * password and the new recovery key. */
export async function replacementAccount(
  password: string,
  sign: NextKey,
  previous: UserKeys[],
): Promise<{ request: ReplacementKeys; recoveryWords: string[]; keys: UserKeys; next: NextKey }> {
  if (previous.length === 0) throw new Error("A key replacement keeps the old keys");
  await sodiumReady();
  const box = sodium.crypto_box_keypair();
  const keys: UserKeys = {
    boxPublic: box.publicKey,
    boxPrivate: box.privateKey,
    signPublic: sign.signPublic,
    signPrivate: sign.signPrivate,
  };
  const { next, recoveryWords, fields, previous: wrapped } = await wrapAccount(keys, password, previous);
  const { kdfSalt, authKey, ...rest } = fields;
  return { request: { ...rest, ...wrapped, newKdfSalt: kdfSalt, newAuthKey: authKey }, recoveryWords, keys, next };
}

/** 32 bytes plus an 8-bit checksum (first byte of SHA-256) as 24 words. */
export function recoveryWordsFromKey(key: Uint8Array): string[] {
  if (key.length !== 32) throw new Error("Recovery key must be 32 bytes");
  const bytes = new Uint8Array(33);
  bytes.set(key);
  bytes[32] = sha256(key)[0]!;
  let bits = "";
  for (const b of bytes) bits += b.toString(2).padStart(8, "0");
  const words: string[] = [];
  for (let i = 0; i < 24; i++) words.push(WORDLIST[parseInt(bits.slice(i * 11, i * 11 + 11), 2)]!);
  return words;
}

export function recoveryKeyFromWords(words: string[]): Uint8Array {
  const clean = words.map((w) => w.trim().toLowerCase()).filter((w) => w.length > 0);
  if (clean.length !== 24) throw new Error("A recovery key has 24 words");
  let bits = "";
  for (const w of clean) {
    const i = WORDLIST.indexOf(w);
    if (i < 0) throw new Error(`"${w}" is not a recovery key word`);
    bits += i.toString(2).padStart(11, "0");
  }
  const bytes = new Uint8Array(33);
  for (let i = 0; i < 33; i++) bytes[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  const key = bytes.slice(0, 32);
  if (sha256(key)[0] !== bytes[32]) throw new Error("The recovery key words do not check out; look for a typo");
  return key;
}
