import assert from "assert";
import sinon from "sinon";
import { downloadOtaConfig, OtaCache } from "../../src/service/ota";
import { getOta, warmOtaConfig } from "../../src/routes/getOta";
import { config } from "../../src/config";
import { serviceModeMiddleware } from "../../src/middleware/serviceMode";
import express from "express";
import { AddressInfo } from "net";

const DIRECTORY_SHA = "a".repeat(40);
const FILE_SHA = "b".repeat(40);
const FILE_TEXT = JSON.stringify({ schemaVersion: 1, data: { enabled: true } });
const API = "https://api.github.com/repos/hanydd/BilibiliSponsorBlock";

function delayedResponse(value: unknown, delay: number, signal: AbortSignal): Promise<Response> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", abort);
            resolve(new Response(JSON.stringify(value)));
        }, delay);
        const abort = () => {
            clearTimeout(timer);
            reject(signal.reason);
        };
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
    });
}

describe("OTA directory proxy", () => {
    const sandbox = sinon.createSandbox();
    let fetchStub: sinon.SinonStub;
    let entry: Record<string, unknown>;
    let fileText: string;
    let truncated: boolean;

    beforeEach(() => {
        entry = { path: "otherConfig.json", type: "blob", mode: "100644", sha: FILE_SHA, size: Buffer.byteLength(FILE_TEXT) };
        fileText = FILE_TEXT;
        truncated = false;
        fetchStub = sandbox.stub(globalThis, "fetch").callsFake((url) => {
            let data: unknown;
            if (url === `${API}/git/trees/master`)
                data = { truncated: false, tree: [{ path: "ota", type: "tree", mode: "040000", sha: DIRECTORY_SHA }] };
            else if (url === `${API}/git/trees/${DIRECTORY_SHA}`) data = { truncated, tree: [entry] };
            else if (url === `${API}/git/blobs/${FILE_SHA}`)
                data = { encoding: "base64", content: Buffer.from(fileText).toString("base64") };
            else throw new Error("Unexpected URL");
            return Promise.resolve(new Response(JSON.stringify(data)));
        });
    });
    afterEach(() => sandbox.restore());

    it("automatically reads a new JSON type from a fixed directory at immutable SHAs", async () => {
        assert.deepStrictEqual(JSON.parse(await downloadOtaConfig()), {
            schemaVersion: 1,
            configs: { otherConfig: JSON.parse(FILE_TEXT) },
        });
        assert.deepStrictEqual(
            fetchStub.getCalls().map((call) => call.args[0]),
            [`${API}/git/trees/master`, `${API}/git/trees/${DIRECTORY_SHA}`, `${API}/git/blobs/${FILE_SHA}`],
        );
        assert.strictEqual(fetchStub.firstCall.args[1].redirect, "error");
    });

    for (const [name, change] of Object.entries({
        symlink: { mode: "120000" },
        submodule: { type: "commit", mode: "160000" },
        traversal: { path: "../otherConfig.json" },
        unsafeName: { path: "constructor.json" },
        oversized: { size: 64 * 1024 + 1 },
    })) {
        it(`rejects ${name} before downloading the file`, async () => {
            Object.assign(entry, change);
            await assert.rejects(downloadOtaConfig());
            assert.strictEqual(fetchStub.callCount, 2);
        });
    }

    it("rejects truncated directory listings", async () => {
        truncated = true;
        await assert.rejects(downloadOtaConfig());
    });

    it("rejects malformed JSON and dangerous property names", async () => {
        for (const text of ["not JSON", '{"schemaVersion":1,"data":{"__proto__":{"polluted":true}}}']) {
            fileText = text;
            entry.size = Buffer.byteLength(text);
            await assert.rejects(downloadOtaConfig());
        }
    });

    it("rejects oversized upstream bodies while streaming", async () => {
        fetchStub.resolves(new Response("x".repeat(256 * 1024 + 1)));
        await assert.rejects(downloadOtaConfig(), /too large/);
    });

    it("downloads 16 files in six seconds with at most four concurrent blob requests", async () => {
        const clock = sandbox.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        const entries = Array.from({ length: 16 }, (_, index) => ({
            ...entry,
            path: `config${index}.json`,
            sha: index.toString(16).padStart(40, "0"),
        }));
        let active = 0;
        let peak = 0;
        let finished = false;
        fetchStub.callsFake((url, options) => {
            const blob = String(url).includes("/git/blobs/");
            const value = String(url).endsWith("/git/trees/master")
                ? { truncated: false, tree: [{ path: "ota", type: "tree", mode: "040000", sha: DIRECTORY_SHA }] }
                : blob
                  ? { encoding: "base64", content: Buffer.from(FILE_TEXT).toString("base64") }
                  : { truncated: false, tree: entries };
            if (blob) {
                active++;
                peak = Math.max(peak, active);
            }
            return delayedResponse(value, 1000, options.signal).finally(() => {
                if (blob) active--;
            });
        });
        const pending = downloadOtaConfig().then((body) => {
            finished = true;
            return body;
        });
        await clock.tickAsync(5999);
        assert.strictEqual(finished, false);
        await clock.tickAsync(1);
        assert.strictEqual(Object.keys(JSON.parse(await pending).configs).length, 16);
        assert.strictEqual(peak, 4);
        assert.strictEqual(active, 0);
        assert.strictEqual(fetchStub.callCount, 18);
    });

    it("limits the entire cold download to twelve seconds and backs off on failure", async () => {
        const clock = sandbox.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        fetchStub.callsFake((url, options) => {
            const value = String(url).endsWith("/git/trees/master")
                ? { truncated: false, tree: [{ path: "ota", type: "tree", mode: "040000", sha: DIRECTORY_SHA }] }
                : { truncated: false, tree: [entry] };
            return delayedResponse(value, 6000, options.signal);
        });
        sandbox.stub(console, "warn");
        let finished = false;
        const cache = new OtaCache();
        const pending = cache.get().then((body) => {
            finished = true;
            return body;
        });
        await clock.tickAsync(11_999);
        assert.strictEqual(finished, false);
        await clock.tickAsync(1);
        assert.strictEqual(await pending, null);
        assert.strictEqual(fetchStub.callCount, 2);
        assert(fetchStub.getCalls().every((call) => call.args[1].signal.aborted));
        assert.strictEqual(await cache.get(), null);
        assert.strictEqual(fetchStub.callCount, 2);
        assert.strictEqual(clock.countTimers(), 0);
    });

    it("applies the total timeout while an upstream response body is stalled", async () => {
        const clock = sandbox.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        fetchStub.callsFake((url, options) => {
            if (String(url).endsWith("/git/trees/master"))
                return Promise.resolve(
                    new Response(
                        JSON.stringify({
                            truncated: false,
                            tree: [{ path: "ota", type: "tree", mode: "040000", sha: DIRECTORY_SHA }],
                        }),
                    ),
                );
            if (String(url).endsWith(`/git/trees/${DIRECTORY_SHA}`)) {
                return Promise.resolve(new Response(JSON.stringify({ truncated: false, tree: [entry] })));
            }
            return Promise.resolve(
                new Response(
                    new ReadableStream<Uint8Array>({
                        start(controller) {
                            options.signal.addEventListener("abort", () => controller.error(options.signal.reason), { once: true });
                        },
                    }),
                ),
            );
        });
        const rejected = assert.rejects(downloadOtaConfig(), /abort/i);
        await clock.tickAsync(12_000);
        await rejected;
        assert.strictEqual(fetchStub.callCount, 3);
        assert.strictEqual(clock.countTimers(), 0);
    });

    it("cancels an in-flight blob when another file is invalid", async () => {
        const entries = [entry, { ...entry, path: "anotherConfig.json", sha: "c".repeat(40) }];
        let cancelled = false;
        fetchStub.callsFake((url, options) => {
            if (String(url).endsWith("/git/trees/master"))
                return Promise.resolve(
                    new Response(
                        JSON.stringify({
                            truncated: false,
                            tree: [{ path: "ota", type: "tree", mode: "040000", sha: DIRECTORY_SHA }],
                        }),
                    ),
                );
            if (String(url).endsWith(`/git/trees/${DIRECTORY_SHA}`)) {
                return Promise.resolve(new Response(JSON.stringify({ truncated: false, tree: entries })));
            }
            if (String(url).endsWith(`/git/blobs/${FILE_SHA}`)) return Promise.resolve(new Response("not JSON"));
            return new Promise((_resolve, reject) => {
                options.signal.addEventListener(
                    "abort",
                    () => {
                        cancelled = true;
                        reject(options.signal.reason);
                    },
                    { once: true },
                );
            });
        });
        await assert.rejects(downloadOtaConfig());
        assert.strictEqual(cancelled, true);
        assert.strictEqual(fetchStub.callCount, 4);
    });

    it("counts depth from the complete response root, including both wrapper levels", async () => {
        for (const [nesting, accepted] of [
            [28, true],
            [29, false],
            [30, false],
        ] as const) {
            let data: Record<string, unknown> = { leaf: "ok" };
            for (let index = 0; index < nesting; index++) data = { next: data };
            fileText = JSON.stringify({ schemaVersion: 1, data });
            entry.size = Buffer.byteLength(fileText);
            if (accepted) assert(JSON.parse(await downloadOtaConfig()).configs.otherConfig);
            else await assert.rejects(downloadOtaConfig(), /Invalid OTA config file/);
        }
    });

    it("returns 503 when disabled, and serves cached JSON in mirror mode", async () => {
        const enabled = config.ota.enabled;
        const mode = config.mode;
        config.mode = "mirror";
        const app = express();
        app.use(serviceModeMiddleware);
        app.get("/api/ota", getOta);
        const server = app.listen(0, "127.0.0.1");
        await new Promise<void>((resolve) => server.once("listening", resolve));
        // Use the original native fetch for local HTTP calls; only GitHub is stubbed.
        const nativeFetch = fetchStub.wrappedMethod as typeof fetch;
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ota`;
        try {
            config.ota.enabled = false;
            warmOtaConfig();
            assert.strictEqual(fetchStub.callCount, 0);
            assert.strictEqual((await nativeFetch(url)).status, 503);
            config.ota.enabled = true;
            warmOtaConfig();
            warmOtaConfig();
            const response = await nativeFetch(`${url}?url=http://127.0.0.1/private`);
            assert.strictEqual(response.status, 200);
            assert.strictEqual(response.headers.get("x-bsb-service-role"), "mirror");
            assert.deepStrictEqual(await response.json(), { schemaVersion: 1, configs: { otherConfig: JSON.parse(FILE_TEXT) } });
            assert.strictEqual(fetchStub.callCount, 3);
        } finally {
            config.ota.enabled = enabled;
            config.mode = mode;
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });
});

describe("OTA cache", () => {
    const sandbox = sinon.createSandbox();
    afterEach(() => sandbox.restore());

    it("coalesces initial requests, refreshes after one hour, and preserves cache on failure", async () => {
        let now = 0;
        const download = sandbox.stub().resolves("first");
        const cache = new OtaCache(download, () => now);
        assert.deepStrictEqual(await Promise.all([cache.get(), cache.get()]), ["first", "first"]);
        assert.strictEqual(download.callCount, 1);
        now = 60 * 60 * 1000 - 1;
        assert.strictEqual(await cache.get(), "first");
        assert.strictEqual(download.callCount, 1);
        now += 1;
        download.rejects(new Error("offline"));
        sandbox.stub(console, "warn");
        assert.strictEqual(await cache.get(), "first");
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.strictEqual(download.callCount, 2);
        now += 15 * 60 * 1000 - 1;
        assert.strictEqual(await cache.get(), "first");
        assert.strictEqual(download.callCount, 2);
        now += 1;
        download.resolves("second");
        await cache.get();
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.strictEqual(await cache.get(), "second");
    });

    it("backs off after initial failure without publishing partial data", async () => {
        const download = sandbox.stub().rejects(new Error("bad file"));
        sandbox.stub(console, "warn");
        const cache = new OtaCache(download, () => 0);
        assert.strictEqual(await cache.get(), null);
        assert.strictEqual(await cache.get(), null);
        assert.strictEqual(download.callCount, 1);
    });
});
