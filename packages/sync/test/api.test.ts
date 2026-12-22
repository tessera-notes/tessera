import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SyncApi, SyncApiError } from "../src/api";
import { deriveAccountKeys, fromB64u, newAccount } from "../src/crypto";
import { startServer, type TestServer } from "./helpers/server";

let server: TestServer;
beforeAll(async () => {
  server = await startServer();
});
afterAll(() => server.stop());

describe("SyncApi", () => {
  it("signs up, logs in, lists devices", async () => {
    const { signup } = await newAccount("a long password");
    const api = new SyncApi(server.url);
    const created = await api.signup({
      ...signup,
      email: "me@example.com",
      setupCode: server.setupCode,
      device: { name: "Laptop", platform: "linux" },
    });
    expect(created.isAdmin).toBe(true);
    expect(api.token).toBe(created.token);

    const phone = new SyncApi(server.url);
    const pre = await phone.prelogin("ME@example.com");
    expect(pre.kdfSalt).toBe(signup.kdfSalt);
    const { authKey } = await deriveAccountKeys("a long password", fromB64u(pre.kdfSalt), pre.kdf);
    const login = await phone.login("me@example.com", authKey, { name: "Phone", platform: "android" });
    expect(login.userId).toBe(created.userId);
    expect(login.encPrivateMaster).toBe(signup.encPrivateMaster);

    const devices = await phone.devices();
    expect(devices.map((d) => d.name).sort()).toEqual(["Laptop", "Phone"]);
    expect(devices.find((d) => d.current)?.name).toBe("Phone");
    expect((await api.me()).email).toBe("me@example.com");

    await phone.deleteDevice(created.deviceId);
    const err = await api.me().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SyncApiError);
    expect((err as SyncApiError).status).toBe(401);
    expect((err as SyncApiError).code).toBe("session_revoked");
  });

  it("reports a network failure as code network", async () => {
    const api = new SyncApi("http://127.0.0.1:9");
    const err = await api.prelogin("x@example.com").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SyncApiError);
    expect((err as SyncApiError).code).toBe("network");
  });
});
