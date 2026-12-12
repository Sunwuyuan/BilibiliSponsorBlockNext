import assert from "assert";
import http from "http";
import { AddressInfo } from "net";
import { NginxQpsSampler, NginxVtsConfig, readVtsCounters } from "../../src/service/nginxVts";

describe("Nginx one-minute QPS", () => {
    const options: NginxVtsConfig = { enabled: true, url: "http://localhost/vts/format/json", socketPath: "" };
    const base = 1788678000000;

    function fixture() {
        let clock = 0;
        let requests = 0;
        let outBytes = 0;
        let loadedAt = 1;
        let failed = false;
        let wallOffset = 0;
        const sampler = new NginxQpsSampler(
            () => {
                if (failed) return Promise.reject(new Error("unavailable"));
                return Promise.resolve({ requests, outBytes, loadedAt, sampledAt: base + clock + wallOffset });
            },
            () => clock,
        );
        return {
            sampler,
            sample(time: number, count: number, settings: Partial<NginxVtsConfig> = {}) {
                clock = time;
                requests = count;
                return sampler.sample({ ...options, ...settings });
            },
            fail(value: boolean) {
                failed = value;
            },
            bytes(value: number) {
                outBytes = value;
            },
            reload() {
                loadedAt++;
            },
            jumpClock() {
                wallOffset += 10000;
            },
        };
    }

    it("uses the observed interval and preserves genuine zero traffic", async () => {
        const f = fixture();
        assert.strictEqual(await f.sample(0, 100), null);
        const sample = await f.sample(61250, 6225);
        assert.deepStrictEqual(sample, {
            qps1m: 100,
            requestCount: 6125,
            windowSeconds: 61.25,
            outBytes: 0,
            egressMbps1m: 0,
            windowStartedAt: base,
            windowEndedAt: base + 61250,
        });
        assert.strictEqual((await f.sample(121250, 6225))?.qps1m, 0);
    });

    it("samples HTTP bytes over the same window and rejects byte counter resets", async () => {
        const f = fixture();
        f.bytes(500);
        await f.sample(0, 100);
        f.bytes(7656750);
        const sample = await f.sample(61250, 6225);
        assert.strictEqual(sample?.outBytes, 7656250);
        assert.strictEqual(sample?.egressMbps1m, 1);
        assert.strictEqual((await f.sample(121250, 6225))?.egressMbps1m, 0);
        f.bytes(0);
        assert.strictEqual(await f.sample(181250, 7000), null);
        f.bytes(7500000);
        assert.strictEqual((await f.sample(241250, 8000))?.egressMbps1m, 1);
    });

    it("restarts the baseline after failed reads and counter resets", async () => {
        const f = fixture();
        await f.sample(0, 100);
        f.fail(true);
        assert.strictEqual(await f.sample(60000, 200), null);
        f.fail(false);
        assert.strictEqual(await f.sample(120000, 300), null);
        assert.strictEqual((await f.sample(180000, 600))?.qps1m, 5);
        assert.strictEqual(await f.sample(240000, 0), null);
        assert.strictEqual((await f.sample(300000, 60))?.qps1m, 1);
    });

    it("rejects long gaps, reloads, clock jumps and source changes", async () => {
        const f = fixture();
        await f.sample(0, 0);
        assert.strictEqual(await f.sample(120000, 120), null);
        assert.strictEqual((await f.sample(180000, 180))?.qps1m, 1);
        f.reload();
        assert.strictEqual(await f.sample(240000, 240), null);
        f.jumpClock();
        assert.strictEqual(await f.sample(300000, 300), null);
        assert.strictEqual(await f.sample(360000, 360, { socketPath: "/different.sock" }), null);
    });

    it("clears history when disabled", async () => {
        const f = fixture();
        await f.sample(0, 0);
        assert.strictEqual(await f.sample(60000, 60, { enabled: false }), null);
        assert.strictEqual(await f.sample(120000, 120), null);
    });

    it("reads only API counters and rejects malformed upstream data", async () => {
        let body: unknown = {
            moduleVersion: "v0.2.7",
            loadMsec: 123,
            nowMsec: base,
            connections: { requests: 99999 },
            hostName: "internal-host",
            filterZones: { bsb_api_total: { api: { requestCounter: 500, outBytes: 12345 } } },
        };
        const server = http.createServer((_req, res) => {
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify(body));
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/vts/format/json`;
        try {
            assert.deepStrictEqual(await readVtsCounters({ ...options, url }), {
                requests: 500,
                outBytes: 12345,
                loadedAt: 123,
                sampledAt: base,
            });
            body = { moduleVersion: "v0.2.7", loadMsec: 123, nowMsec: base };
            assert.strictEqual((await readVtsCounters({ ...options, url })).requests, 0);
            body = {
                moduleVersion: "v0.2.7",
                loadMsec: 123,
                nowMsec: base,
                filterZones: { bsb_api_total: { api: { requestCounter: -1 } } },
            };
            await assert.rejects(readVtsCounters({ ...options, url }));
            for (const outBytes of [undefined, -1, "100", Number.MAX_SAFE_INTEGER + 1]) {
                body = {
                    moduleVersion: "v0.2.7",
                    loadMsec: 123,
                    nowMsec: base,
                    filterZones: { bsb_api_total: { api: { requestCounter: 500, outBytes } } },
                };
                await assert.rejects(readVtsCounters({ ...options, url }));
            }
        } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });
});
