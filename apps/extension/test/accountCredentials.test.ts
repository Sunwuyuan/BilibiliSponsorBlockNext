import { createHash, webcrypto } from "crypto";
import Config from "../src/config";
import {
    importWebAccount,
    migrateLegacyAccount,
    restoreCredentials,
    verifyCurrentAccount,
} from "../src/requests/accountCredentials";
import { importSeed, legacySeed, storedSigner } from "../src/requests/accountKey";

jest.mock("../src/config", () => ({ __esModule: true, default: { config: {}, local: {}, ready: Promise.resolve() } }));
jest.mock("../src/config/serverPreferences", () => ({
    getEffectiveServers: () => ({ primary: mockPrimary, mirrors: mockMirrors }),
}));
jest.mock("../src/requests/accountKey", () => ({
    ...jest.requireActual("../src/requests/accountKey"),
    storedSigner: jest.fn(),
    saveSigner: jest.fn(),
}));

let mockPrimary: string;
let mockMirrors: string[] = [];
const server = "https://new.example";
const id = "legacy-test-id".repeat(4);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
let user = id;
for (let i = 0; i < 5000; i++) user = digest(user);
let key: string, unbound: string, seed: string;
const request = jest.fn();
const reply = (account: string) => new Response(JSON.stringify({ key, user: account }));

beforeAll(async () => {
    Object.defineProperties(globalThis, {
        crypto: { value: webcrypto, configurable: true },
        navigator: { value: { locks: { request: (_: string, run: () => unknown) => run() } }, configurable: true },
        chrome: { value: { i18n: { getMessage: (name: string) => name } }, configurable: true },
        fetch: { value: request, configurable: true },
    });
    seed = await legacySeed(id);
    const pair = await importSeed(seed);
    key = pair.key;
    unbound = digest("BSB/decentration/account/v1\0" + key);
    (storedSigner as jest.Mock).mockResolvedValue(pair.privateKey);
});

beforeEach(() => {
    mockPrimary = server;
    mockMirrors = [];
    request.mockReset().mockImplementation(async () => reply(unbound));
    Config.config.userID = id;
    Config.local.legacyAccountSelected = false;
    Config.local.signingAccount = { key, user, server: "https://old.example" };
});

test("web import checks the confirmed key and refuses a concurrent account switch", async () => {
    await expect(importWebAccount(seed, unbound, key, user)).rejects.toThrow("公钥");
    await expect(importWebAccount(seed, key, unbound, user)).rejects.toThrow("切换");
    expect(request).not.toHaveBeenCalled();
    request.mockImplementationOnce(async () => {
        Config.local.signingAccount = null;
        return reply(user);
    });
    await expect(importWebAccount(seed, key, key, user)).rejects.toThrow("切换");
    expect(Config.local.signingAccount).toBeNull();
});

test("web import requires the same migrated identity and never sends the legacy ID", async () => {
    await expect(importWebAccount(seed, key, key, user)).rejects.toThrow("身份");
    request.mockResolvedValueOnce(reply(user));
    await importWebAccount(seed, key, key, user);
    expect(Config.local.signingAccount).toMatchObject({ key, user, server });
    expect(request.mock.calls.map(([, options]) => options.body)).toEqual(["{}", "{}"]);
});

test("switching servers reuses a federated binding by signature alone", async () => {
    request.mockResolvedValueOnce(reply(user));
    await verifyCurrentAccount();
    expect(Config.local.signingAccount).toMatchObject({ server, user, migrationMissing: false });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][1]).toMatchObject({ body: "{}", headers: { "X-BSB-Auth": expect.any(String) } });
});

test("missing data allows signing without migration, including on restore", async () => {
    await restoreCredentials(seed, id);
    expect(Config.local.signingAccount).toMatchObject({ server, user: unbound, migrationMissing: true });
    expect(request.mock.calls.map(([, options]) => options.body)).toEqual(["{}"]);
    request.mockResolvedValueOnce(reply(unbound)).mockResolvedValueOnce(reply(user));
    await migrateLegacyAccount(server, key);
    expect(request.mock.calls.map(([, options]) => options.body)).toEqual(["{}", "{}", JSON.stringify({ s: id })]);
    expect(Config.local.signingAccount).toMatchObject({ key, server, user, migrationMissing: false });
});

test("sync between the prompt and click prevents resending the legacy ID", async () => {
    Config.local.signingAccount = null;
    await verifyCurrentAccount();
    request.mockResolvedValueOnce(reply(user));
    await migrateLegacyAccount(server, key);
    expect(request.mock.calls.map(([, options]) => options.body)).toEqual(["{}", "{}"]);
    expect(Config.local.signingAccount.user).toBe(user);
});

test("key-only accounts have no migration action", async () => {
    Config.config.userID = null;
    await verifyCurrentAccount();
    expect(Config.local.signingAccount.migrationMissing).toBe(false);
    await expect(migrateLegacyAccount(server, key)).rejects.toThrow("accountCredentialMismatch");
    expect(request).toHaveBeenCalledTimes(1);
});

test.each([404, 500, 200])("HTTP %i or an unrelated binding cannot trigger migration", async (status) => {
    request.mockResolvedValueOnce(new Response(JSON.stringify({ key, user: digest("other") }), { status }));
    await expect(verifyCurrentAccount()).rejects.toThrow();
    expect(Config.local.signingAccount.server).toBe("https://old.example");
    expect(request).toHaveBeenCalledTimes(1);
});

test("only the built-in main site automatically migrates an unbound legacy account", async () => {
    mockPrimary = "https://bsb.wuyuan.dev";
    Config.local.signingAccount = null;
    request.mockResolvedValueOnce(reply(unbound)).mockResolvedValueOnce(reply(user));
    await verifyCurrentAccount();
    expect(request.mock.calls.map(([url, options]) => [url, options.body])).toEqual([
        [mockPrimary + "/api/federation/auth", "{}"],
        [mockPrimary + "/api/federation/auth", JSON.stringify({ s: id })],
    ]);
    expect(Config.local.signingAccount).toMatchObject({ server: mockPrimary, user, migrationMissing: false });
    mockPrimary = "https://bsb.wuyuan.dev.example";
    await verifyCurrentAccount();
    expect(request.mock.calls.slice(2).map(([, options]) => options.body)).toEqual(["{}"]);
    expect(Config.local.signingAccount).toMatchObject({ server: mockPrimary, migrationMissing: true });
});

test("main site skips migration when a binding already exists", async () => {
    mockPrimary = "https://bsb.wuyuan.dev";
    request.mockResolvedValueOnce(reply(user));
    await restoreCredentials(seed, id);
    expect(request.mock.calls.map(([, options]) => options.body)).toEqual(["{}"]);
});

test("fails over account verification to a healthy HTTPS mirror without sending legacy ID", async () => {
    mockPrimary = "https://bsb.wuyuan.dev";
    mockMirrors = ["http://insecure.example:9876", "https://mirror-a.example", "https://mirror-b.example"];
    Config.local.signingAccount = null;
    request
        .mockResolvedValueOnce(new Response("Unavailable", { status: 503 }))
        .mockResolvedValueOnce(new Response("Not Found", { status: 404 }))
        .mockResolvedValueOnce(reply(unbound));

    await verifyCurrentAccount();

    expect(request.mock.calls.map(([url, options]) => [url, options.body])).toEqual([
        ["https://bsb.wuyuan.dev/api/federation/auth", "{}"],
        ["https://mirror-a.example/api/federation/auth", "{}"],
        ["https://mirror-b.example/api/federation/auth", "{}"],
    ]);
    expect(Config.local.signingAccount).toMatchObject({
        key,
        user: unbound,
        server: "https://mirror-b.example",
        migrationMissing: true,
    });
});
