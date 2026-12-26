import { describe, expect, it } from "vitest";
import {
  b64u,
  canonicalJson,
  decrypt,
  DecryptError,
  deriveAccountKeys,
  encrypt,
  fromB64u,
  hashNextKey,
  newAccount,
  openSealed,
  randomId,
  recoveryKeyFromWords,
  recoveryWordsFromKey,
  recoveryWrapKey,
  rewrapForPassword,
  seal,
  sha256,
  sign,
  unlockPrivateKeys,
  unlockWithRecovery,
  unwrapNextKey,
  unwrapPreviousKeys,
  verify,
  wrapNextKey,
  wrapPreviousKeys,
} from "../src/crypto";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

describe("account keys", () => {
  it("derives the pinned Argon2id known answer", async () => {
    const start = performance.now();
    const { masterKey, authKey } = await deriveAccountKeys("correct horse", new Uint8Array(16));
    console.log(`deriveAccountKeys took ${Math.round(performance.now() - start)} ms`);
    expect(hex(masterKey)).toBe("de9812ee94b12a7bfc7aad114255420ca86ea72abb07111fa8ef127926f0f5f3");
    expect(hex(authKey)).toBe("d8a300b36ed77c4399a28eca61e5a10bb565703ef3ae653e2194d60ae2dc484b");
  });

  it("creates an account whose private keys unlock with the password and the recovery words", async () => {
    const { signup, recoveryWords, keys } = await newAccount("hunter2 hunter2");
    expect(recoveryWords).toHaveLength(24);
    expect(fromB64u(signup.kdfSalt)).toHaveLength(16);
    expect(signup.kdf).toEqual({ alg: "argon2id13", memKiB: 65536, ops: 3, par: 1 });
    const { masterKey, authKey } = await deriveAccountKeys("hunter2 hunter2", fromB64u(signup.kdfSalt));
    expect(signup.authKey).toBe(b64u(authKey));
    const unlocked = unlockPrivateKeys(fromB64u(signup.encPrivateMaster), masterKey);
    expect(hex(unlocked.boxPublic)).toBe(hex(keys.boxPublic));
    expect(hex(unlocked.signPublic)).toBe(hex(keys.signPublic));
    expect(signup.boxPublic).toBe(b64u(keys.boxPublic));
    expect(signup.signPublic).toBe(b64u(keys.signPublic));
    const viaRecovery = unlockWithRecovery(fromB64u(signup.encPrivateRecovery), recoveryKeyFromWords(recoveryWords));
    expect(hex(viaRecovery.signPrivate)).toBe(hex(keys.signPrivate));
    expect(() => unlockPrivateKeys(fromB64u(signup.encPrivateMaster), new Uint8Array(32))).toThrow(DecryptError);
  });
});

describe("next and previous keys", () => {
  it("wrapNextKey round-trips and refuses another master key", async () => {
    const { next } = await newAccount("next key password");
    const masterKey = new Uint8Array(32).fill(3);
    const data = wrapNextKey(next.signPrivate, masterKey);
    const got = unwrapNextKey(data, masterKey);
    expect(hex(got.signPrivate)).toBe(hex(next.signPrivate));
    expect(hex(got.signPublic)).toBe(hex(next.signPublic));
    expect(() => unwrapNextKey(data, new Uint8Array(32))).toThrow(DecryptError);
    // The AD keeps it apart from the other wrapped blobs: decryption itself
    // fails under any other AD (not just the size check after it), and a
    // previous-keys blob does not open as a next key.
    expect(hex(decrypt(masterKey, data, "tessera-next-key-v1"))).toBe(hex(next.signPrivate));
    for (const ad of ["tessera-previous-keys-v1", "tessera-next-key-v2", ""]) {
      expect(() => decrypt(masterKey, data, ad)).toThrow(DecryptError);
    }
    expect(() => unwrapPreviousKeys(data, masterKey)).toThrow(DecryptError);
    const { keys } = await newAccount("other keys");
    const previous = wrapPreviousKeys([keys], masterKey);
    expect(() => decrypt(masterKey, previous, "tessera-next-key-v1")).toThrow(DecryptError);
    expect(() => unwrapNextKey(previous, masterKey)).toThrow(DecryptError);
  });

  it("previous keys round-trip in order", async () => {
    const { keys: a } = await newAccount("first keys");
    const { keys: b } = await newAccount("second keys");
    const key = new Uint8Array(32).fill(5);
    const data = wrapPreviousKeys([a, b], key);
    expect(data.length).toBe(24 + 2 * 96 + 16);
    const got = unwrapPreviousKeys(data, key);
    expect(got.map((k) => Object.values(k).map(hex))).toEqual(
      [a, b].map((k) => [k.boxPrivate, k.boxPublic, k.signPrivate, k.signPublic].map(hex)),
    );
    expect(() => unwrapPreviousKeys(data, new Uint8Array(32))).toThrow(DecryptError);
    expect(() => unwrapPreviousKeys(encrypt(key, new Uint8Array(97), "tessera-previous-keys-v1"), key)).toThrow(DecryptError);
    expect(() => wrapPreviousKeys([], key)).toThrow();
  });

  it("newAccount commits to its next key", async () => {
    const { signup, next, keys, recoveryWords } = await newAccount("committing password");
    expect(signup.nextSignHash).toBe(hashNextKey(next.signPublic));
    expect(signup.nextSignHash).toBe(b64u(sha256(next.signPublic)));
    expect(hex(next.signPublic)).not.toBe(hex(keys.signPublic));
    const { masterKey } = await deriveAccountKeys("committing password", fromB64u(signup.kdfSalt));
    expect(hex(unwrapNextKey(fromB64u(signup.encNextKey), masterKey).signPublic)).toBe(hex(next.signPublic));
    const recovery = recoveryWrapKey(recoveryKeyFromWords(recoveryWords));
    expect(hex(unwrapNextKey(fromB64u(signup.encNextKeyRecovery), recovery).signPublic)).toBe(hex(next.signPublic));
  });

  it("rewraps the next and previous keys under a new password only when given", async () => {
    const { keys, next } = await newAccount("old password");
    const plain = await rewrapForPassword(keys, "new password");
    expect(plain.encNextKey).toBeUndefined();
    expect(plain.encPreviousKeys).toBeUndefined();
    expect((await rewrapForPassword(keys, "new password", { previous: [] })).encPreviousKeys).toBeUndefined();
    const full = await rewrapForPassword(keys, "new password", { next, previous: [keys] });
    const { masterKey } = await deriveAccountKeys("new password", fromB64u(full.kdfSalt));
    expect(hex(unwrapNextKey(fromB64u(full.encNextKey!), masterKey).signPrivate)).toBe(hex(next.signPrivate));
    expect(unwrapPreviousKeys(fromB64u(full.encPreviousKeys!), masterKey).map((k) => hex(k.boxPrivate))).toEqual([hex(keys.boxPrivate)]);
  });
});

describe("key derivation parameters", () => {
  it("refuses parameters weaker than the defaults or absurdly large ones", async () => {
    const salt = new Uint8Array(16);
    for (const kdf of [
      { alg: "argon2id13", memKiB: 8, ops: 1, par: 1 },
      { alg: "argon2id13", memKiB: 65536, ops: 2, par: 1 },
      { alg: "argon2id13", memKiB: 4 * 1024 * 1024, ops: 3, par: 1 },
      { alg: "argon2id13", memKiB: 65536, ops: 100, par: 1 },
    ]) {
      await expect(deriveAccountKeys("pw", salt, kdf), JSON.stringify(kdf)).rejects.toThrow(/key derivation/i);
    }
    await expect(deriveAccountKeys("pw", salt, { alg: "argon2id13", memKiB: 131072, ops: 4, par: 1 })).resolves.toBeDefined();
  });
});

describe("encryption", () => {
  const key = new Uint8Array(32).fill(7);
  it("round trips and binds the associated data", async () => {
    await newAccount("warm up libsodium");
    const data = encrypt(key, new TextEncoder().encode("hello"), "v|f|1");
    expect(data.length).toBe(24 + 5 + 16);
    expect(new TextDecoder().decode(decrypt(key, data, "v|f|1"))).toBe("hello");
    expect(() => decrypt(key, data, "v|f|2")).toThrow(DecryptError);
    const other = encrypt(key, new TextEncoder().encode("hello"), "v|f|1");
    expect(hex(other)).not.toBe(hex(data));
  });

  it("seals a vault key to a member", async () => {
    const { keys } = await newAccount("member password");
    const vaultKey = new Uint8Array(32).fill(9);
    const sealed = seal(vaultKey, keys.boxPublic);
    expect(hex(openSealed(sealed, keys))).toBe(hex(vaultKey));
    const { keys: other } = await newAccount("someone else");
    expect(() => openSealed(sealed, other)).toThrow(DecryptError);
  });
});

describe("signatures", () => {
  it("verifies a signed record and rejects a changed one", async () => {
    const { keys } = await newAccount("signer password");
    const record = { vaultId: "v", epoch: 1, members: ["u"] };
    const sig = sign("tessera-epoch-v1", record, keys.signPrivate);
    expect(sig).toHaveLength(64);
    expect(verify("tessera-epoch-v1", record, sig, keys.signPublic)).toBe(true);
    expect(verify("tessera-epoch-v1", { ...record, epoch: 2 }, sig, keys.signPublic)).toBe(false);
    expect(verify("tessera-change-v1", record, sig, keys.signPublic)).toBe(false);
    expect(verify("tessera-epoch-v1", { members: ["u"], epoch: 1, vaultId: "v" }, sig, keys.signPublic)).toBe(true);
  });
});

describe("encoding helpers", () => {
  it("writes canonical JSON", () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe('{"a":[2,{"c":2,"d":1}],"b":1}');
    expect(canonicalJson({ p: null, s: "é\n" })).toBe('{"p":null,"s":"é\\n"}');
  });

  it("encodes base64url without padding and makes 22-character ids", async () => {
    await newAccount("warm up");
    expect(b64u(new Uint8Array([251, 255]))).toBe("-_8");
    expect(hex(fromB64u("-_8"))).toBe("fbff");
    expect(randomId()).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(hex(sha256(new TextEncoder().encode("abc")))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("round trips recovery words and catches a typo", async () => {
    await newAccount("warm up");
    const key = new Uint8Array(32).map((_, i) => i * 7);
    const words = recoveryWordsFromKey(key);
    expect(words).toHaveLength(24);
    expect(hex(recoveryKeyFromWords(words))).toBe(hex(key));
    expect(hex(recoveryKeyFromWords(words.map((w) => ` ${w.toUpperCase()} `)))).toBe(hex(key));
    const typo = [...words];
    typo[5] = typo[5] === "zoo" ? "abandon" : "zoo";
    expect(() => recoveryKeyFromWords(typo)).toThrow(/recovery/i);
    expect(() => recoveryKeyFromWords([...words.slice(0, 23), "notaword"])).toThrow(/recovery/i);
  });
});
