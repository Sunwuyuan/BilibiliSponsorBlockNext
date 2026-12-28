import { webcrypto } from "crypto";
import Config from "../src/config";
import { generateRandomSeed, importSeed, storedSigner } from "../src/requests/accountKey";
import {
    handleWebappGetAuthState,
    handleWebappAdminSign,
    handleWebappImport,
    handleWebappSignRequest,
    isAllowedWebappOrigin,
} from "../src/requests/background/webappBridgeHandler";

jest.mock("../src/config", () => ({
    __esModule: true,
    default: {
        ready: Promise.resolve(),
        config: { testingServer: false, userID: null },
        local: { legacyAccountSelected: false, signingAccount: null },
    },
}));

jest.mock("../src/config/serverPreferences", () => ({
    getEffectiveServers: () => ({
        primary: "https://bsb.wuyuan.dev",
        mirrors: ["https://mirror.example.org"],
    }),
    getOfficialServers: () => ({
        version: 1,
        nodes: [
            { id: "primary", address: "https://bsb.wuyuan.dev", kind: "primary" },
            { id: "m1", address: "https://official-mirror.example.org", kind: "mirror" },
        ],
    }),
}));

jest.mock("../src/requests/accountKey", () => ({
    ...jest.requireActual("../src/requests/accountKey"),
    storedSigner: jest.fn(),
    saveSigner: jest.fn(),
}));

describe("webappBridgeHandler", () => {
    let publicKey = "";

    beforeAll(async () => {
        Object.defineProperties(globalThis, {
            crypto: { value: webcrypto, configurable: true },
        });
        const imported = await importSeed(generateRandomSeed());
        publicKey = imported.key;
        Config.local.signingAccount = {
            key: publicKey,
            user: "a".repeat(64),
            server: "https://bsb.wuyuan.dev",
        };
        (storedSigner as jest.Mock).mockResolvedValue(imported.privateKey);
        (globalThis as unknown as { chrome: unknown }).chrome = {
            runtime: { getManifest: () => ({ version: "0.18.0", manifest_version: 3 }) },
            storage: {
                local: {
                    get: (_keys: unknown, cb: (items: Record<string, unknown>) => void) => cb({}),
                    set: (_items: Record<string, unknown>, cb?: () => void) => cb?.(),
                },
            },
        };
    });

    test("allows official, configured mirror, and loopback origins while rejecting untrusted domains", () => {
        expect(isAllowedWebappOrigin("https://bsb.wuyuan.dev/browser/")).toBe(true);
        expect(isAllowedWebappOrigin("https://mirror.example.org/uuid/abc/")).toBe(true);
        expect(isAllowedWebappOrigin("https://official-mirror.example.org/")).toBe(true);
        expect(isAllowedWebappOrigin("http://127.0.0.1:5173/federation/")).toBe(true);
        expect(isAllowedWebappOrigin("http://localhost:8080/")).toBe(true);
        expect(isAllowedWebappOrigin("https://evil.example.com/")).toBe(false);
        expect(isAllowedWebappOrigin(undefined)).toBe(false);
    });

    test("only the official site can sign activity requests or initiate account imports", async () => {
        const site = "https://bsb.wuyuan.dev";
        const mirror = "https://mirror.example.org";
        const req = { targetOrigin: site, method: "POST", path: "/api/myActivity?kind=votes&page=1", body: {} };
        expect((await handleWebappSignRequest(site, req)).ok).toBe(true);
        expect((await handleWebappSignRequest(mirror, req)).ok).toBe(false);
        expect((await handleWebappSignRequest(site, { ...req, targetOrigin: mirror })).ok).toBe(false);
        expect((await handleWebappSignRequest(site, { ...req, path: req.path + "&userID=x" })).ok).toBe(false);
        const credentials = { seed: generateRandomSeed(), publicKey, previousKey: "", user: "a".repeat(64) };
        for (const sender of [
            { url: mirror, frameId: 0 },
            { url: site, frameId: 1 },
        ]) {
            expect((await handleWebappImport({ ...sender, tab: {} as chrome.tabs.Tab }, credentials)).ok).toBe(false);
        }
    });

    test("admin signatures require the same node, top frame, active key and exact route and method", async () => {
        const origin = "https://mirror.example.org";
        const sender = { url: origin + "/admin", frameId: 0, tab: {} as chrome.tabs.Tab };
        const req = { targetOrigin: origin, publicKey, method: "GET", path: "/api/federation/admin?filter=all" };
        expect((await handleWebappAdminSign(sender, req)).ok).toBe(true);
        for (const action of ["peers", "permissions", "update", "sync"]) {
            const post = { ...req, method: "POST", path: "/api/federation/admin/" + action };
            expect((await handleWebappAdminSign(sender, post)).ok).toBe(true);
            expect((await handleWebappSignRequest(sender.url, post)).ok).toBe(false);
        }
        for (const change of [
            { targetOrigin: "https://bsb.wuyuan.dev" },
            { publicKey: "b".repeat(64) },
            { method: "POST" },
            { path: "/api/federation/admin/peers" },
            { path: "/api/federation/admin/../auth" },
            { path: "/api/federation/admin/other", method: "POST" },
        ])
            expect((await handleWebappAdminSign(sender, { ...req, ...change })).ok).toBe(false);
        expect((await handleWebappAdminSign({ ...sender, frameId: 1 }, req)).ok).toBe(false);
    });

    test("returns public key and publicUserID without exposing private key", async () => {
        const state = await handleWebappGetAuthState("http://127.0.0.1:5173/", false);
        expect(state.ok).toBe(true);
        expect(state.connected).toBe(true);
        expect(state.authMode).toBe("ed25519");
        expect(state.publicKey).toBe(publicKey);
        expect(state.publicUserID).toBe("a".repeat(64));
        expect("accountSeed" in state).toBe(false);
        expect("privateKey" in state).toBe(false);
    });

    test("signs whitelisted POST actions and rejects non-whitelisted endpoints or untrusted senders", async () => {
        const signed = await handleWebappSignRequest("https://bsb.wuyuan.dev/uuid/test/", {
            targetOrigin: "https://bsb.wuyuan.dev",
            method: "POST",
            path: "/api/voteOnSponsorTime",
            body: { UUID: "seg-1", type: 1 },
        });
        expect(signed.ok).toBe(true);
        expect(signed.authHeader).toBeTruthy();

        const decoded = JSON.parse(Buffer.from(signed.authHeader!, "base64url").toString("utf8"));
        expect(decoded.key).toBe(publicKey);
        expect(typeof decoded.sig).toBe("string");
        expect(decoded.sig).toMatch(/^[0-9a-f]{128}$/);

        const blockedEndpoint = await handleWebappSignRequest("https://bsb.wuyuan.dev/", {
            targetOrigin: "https://bsb.wuyuan.dev",
            method: "POST",
            path: "/api/purgeAllSegments",
            body: {},
        });
        expect(blockedEndpoint.ok).toBe(false);

        const blockedSender = await handleWebappSignRequest("https://evil.example.com/", {
            targetOrigin: "https://bsb.wuyuan.dev",
            method: "POST",
            path: "/api/voteOnSponsorTime",
            body: { UUID: "seg-1", type: 1 },
        });
        expect(blockedSender.ok).toBe(false);
    });
});
