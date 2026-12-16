import { webcrypto } from "crypto";
import Config from "../src/config";
import { importSeed, legacySeed, storedSigner } from "../src/requests/accountKey";
import { callAPI, serverRouter } from "../src/requests/background-request-proxy";

jest.mock("../src/config", () => ({
    __esModule: true,
    default: {
        ready: Promise.resolve(),
        config: { testingServer: false, userID: "legacy-user-secret".repeat(3) },
        local: { legacyAccountSelected: false, signingAccount: null },
    },
}));

jest.mock("../src/config/serverPreferences", () => ({
    getEffectiveServers: () => ({
        primary: "https://primary.example",
        mirrors: ["http://plain-mirror.example:9876", "https://mirror-one.example", "https://mirror-two.example"],
    }),
}));

jest.mock("../src/requests/accountKey", () => ({
    ...jest.requireActual("../src/requests/accountKey"),
    storedSigner: jest.fn(),
    saveSigner: jest.fn(),
}));

describe("signed write failover via ServerRouter", () => {
    const fetchMock = jest.fn();
    let key: string;
    let storageState: Record<string, unknown> = {};

    beforeAll(async () => {
        Object.defineProperties(globalThis, {
            crypto: { value: webcrypto, configurable: true },
            navigator: { value: { locks: { request: (_: string, run: () => unknown) => run() } }, configurable: true },
            chrome: {
                value: {
                    i18n: { getMessage: (name: string) => name },
                    runtime: { getManifest: () => ({ version: "0.18.0" }) },
                    storage: {
                        local: {
                            get: (k: string, cb: (items: Record<string, unknown>) => void) =>
                                cb({ [k]: storageState[k] }),
                            set: (items: Record<string, unknown>, cb?: () => void) => {
                                storageState = { ...storageState, ...items };
                                cb?.();
                            },
                        },
                    },
                },
                configurable: true,
            },
            fetch: { value: fetchMock, configurable: true },
        });
        const seed = await legacySeed("legacy-user-secret".repeat(3));
        const pair = await importSeed(seed);
        key = pair.key;
        (storedSigner as jest.Mock).mockResolvedValue(pair.privateKey);
    });

    beforeEach(async () => {
        fetchMock.mockReset();
        storageState = {};
        Config.config.userID = "legacy-user-secret".repeat(3);
        Config.local.legacyAccountSelected = false;
        Config.local.signingAccount = {
            key,
            user: "a".repeat(64),
            server: "https://primary.example",
            migrationMissing: false,
        };
        await serverRouter.resetCircuit();
    });

    test("fails over signed POST across HTTPS mirrors, strips userID, and re-signs per origin", async () => {
        fetchMock
            .mockResolvedValueOnce(new Response("Bad Gateway", { status: 502 }))
            .mockResolvedValueOnce(new Response("Service Unavailable", { status: 503 }))
            .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }))
            .mockResolvedValue(new Response(JSON.stringify({ key, user: "a".repeat(64) }), { status: 200 }));

        const res = await callAPI("POST", "/api/voteOnSponsorTime?UUID=seg-1&userID=secret&type=1", {
            userID: "secret",
        });

        expect(res.ok).toBe(true);
        expect(res.status).toBe(200);
        const writeCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/voteOnSponsorTime"));
        expect(writeCalls.map(([url]) => url)).toEqual([
            "https://primary.example/api/voteOnSponsorTime?UUID=seg-1&type=1",
            "https://mirror-one.example/api/voteOnSponsorTime?UUID=seg-1&type=1",
            "https://mirror-two.example/api/voteOnSponsorTime?UUID=seg-1&type=1",
        ]);
        for (const [url, init] of writeCalls) {
            expect(String(url)).not.toContain("userID");
            expect(init.body).toBe("{}");
            expect(init.headers["X-BSB-Auth"]).toEqual(expect.any(String));
        }
        const routerStatus = await serverRouter.getStatus();
        expect(routerStatus.activeAddress).toBe("https://mirror-two.example");
    });

    test("pins legacy secret requests to primary without forwarding userID to mirrors", async () => {
        Config.local.legacyAccountSelected = true;
        Config.local.signingAccount = null;
        fetchMock.mockResolvedValue(new Response("Unavailable", { status: 503 }));

        const res = await callAPI("POST", "/api/cidReplacement", { userID: Config.config.userID });
        expect(res.status).toBe(503);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls[0][0]).toBe("https://primary.example/api/cidReplacement");
    });
});
