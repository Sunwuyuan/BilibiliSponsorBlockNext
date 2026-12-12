import assert from "assert";
import axios, { AxiosError } from "axios";
import MockAdapter from "axios-mock-adapter";
import sharp from "sharp";
import sinon from "sinon";
import { createServer } from "http";
import { AddressInfo } from "net";
import { HttpsProxyAgent } from "https-proxy-agent";
import { config } from "../../src/config";
import { BilibiliPreviewClient, previewUrl } from "../../src/service/cid/bilibiliPreview";
import * as rateLimit from "../../src/service/cid/bilibiliRateLimit";

describe("bounded Bilibili CID preview retrieval", function () {
    this.timeout(10000);
    let mock: MockAdapter;
    let primary: string, fallback: string, proxy: string, cdnProxy: string;
    let cdnTLS: typeof config.cidReplacement.cdnTLSMaxVersion;
    let sheet: Buffer;
    const sandbox = sinon.createSandbox();
    let gate: sinon.SinonStub, cooldown: sinon.SinonStub;
    const url = "https://bimp.hdslb.com/videoshot/123.jpg";
    const api = "https://cid-preview.test/x/player/videoshot?bvid=BV1xx411c7mD&cid=123&index=1";
    const manifest = () => ({
        img_x_len: 10,
        img_y_len: 10,
        img_x_size: 16,
        img_y_size: 9,
        index: [0, ...Array.from({ length: 60 }, (_, i) => i * 5)],
        image: [url],
    });

    before(async () => {
        const pixels = Buffer.from(Array.from({ length: 160 * 90 * 3 }, (_, i) => (i * 17 + Math.floor(i / 91)) % 256));
        sheet = await sharp(pixels, { raw: { width: 160, height: 90, channels: 3 } })
            .png()
            .toBuffer();
    });
    beforeEach(() => {
        cdnTLS = config.cidReplacement.cdnTLSMaxVersion;
        config.cidReplacement.cdnTLSMaxVersion = "TLSv1.2";
        cdnProxy = config.cidReplacement.cdnFallbackProxyURL;
        config.cidReplacement.cdnFallbackProxyURL = "";
        proxy = config.cidReplacement.apiProxyURL;
        config.cidReplacement.apiProxyURL = "";
        primary = config.bilibiliApiURL;
        fallback = config.bilibiliFallbackApiURL;
        config.bilibiliApiURL = "https://cid-preview.test";
        config.bilibiliFallbackApiURL = "";
        mock = new MockAdapter(axios);
        gate = sandbox.stub(rateLimit, "waitForBilibiliRequest").resolves();
        cooldown = sandbox.stub(rateLimit, "coolDownBilibiliRequests").resolves();
    });
    afterEach(() => {
        config.cidReplacement.cdnTLSMaxVersion = cdnTLS;
        config.cidReplacement.cdnFallbackProxyURL = cdnProxy;
        config.cidReplacement.apiProxyURL = proxy;
        mock.restore();
        sandbox.restore();
        config.bilibiliApiURL = primary;
        config.bilibiliFallbackApiURL = fallback;
    });

    function metadata(data: any) {
        mock.onGet(api).reply(200, Buffer.from(JSON.stringify({ code: 0, data })));
    }

    it("decodes a sheet once, removes the index sentinel and accounts for downloaded bytes", async () => {
        metadata(manifest());
        mock.onGet(url).reply(200, sheet);
        const client = new BilibiliPreviewClient();
        const fingerprint = await client.getFingerprint("BV1xx411c7mD", "123", 300);
        assert.strictEqual(fingerprint.frames.length, 60);
        assert.strictEqual(fingerprint.frames[0].time, 0);
        assert.strictEqual(fingerprint.frames[59].time, 295);
        assert.strictEqual(Buffer.from(fingerprint.frames[0].pixels, "base64").length, 432);
        assert.ok(client.downloadedBytes > sheet.length);
        assert.strictEqual(mock.history.get.length, 2);
        assert.deepStrictEqual(
            gate.getCalls().map((call) => call.args[0]),
            ["api", "cdn"],
        );
        assert.ok(gate.getCalls().every((call) => call.args[1] === client.signal));
        assert.ok(mock.history.get.every((r) => r.maxRedirects === 0 && r.timeout === 10000 && r.signal));
    });

    it("supports the bounded binary index fallback", async () => {
        const m = manifest();
        const binary = Buffer.alloc(m.index.length * 2);
        m.index.forEach((t, i) => binary.writeUInt16BE(t, i * 2));
        metadata({ ...m, index: [], pvdata: "//boss.hdslb.com/123.bin" });
        mock.onGet("https://boss.hdslb.com/123.bin").reply(200, binary);
        mock.onGet(url).reply(200, sheet);
        const result = await new BilibiliPreviewClient().getFingerprint("BV1xx411c7mD", "123", 300);
        assert.strictEqual(result.frames.length, 60);
    });

    it("blocks arbitrary hosts, credentials, ports and suffix spoofing", () => {
        for (const url of [
            "http://127.0.0.1/a",
            "file:///etc/passwd",
            "https://hdslb.com.evil.test/a",
            "https://user@i0.hdslb.com/a",
            "https://i0.hdslb.com:444/a",
        ]) {
            assert.throws(() => previewUrl(url));
        }
        assert.strictEqual(previewUrl("//bimp.hdslb.com/a.jpg"), "https://bimp.hdslb.com/a.jpg");
    });

    it("rejects unsafe manifests and image hosts before downloading images", async () => {
        for (const data of [
            { ...manifest(), img_x_size: 100000 },
            { ...manifest(), index: [0, 0, 0] },
            { ...manifest(), image: Array(13).fill(url) },
            { ...manifest(), image: ["http://127.0.0.1/a"] },
            { ...manifest(), index: [0, ...Array.from({ length: 60 }, (_, i) => (i === 59 ? 301 : i * 5))] },
        ]) {
            mock.reset();
            metadata(data);
            await assert.rejects(new BilibiliPreviewClient().getFingerprint("BV1xx411c7mD", "123", 300));
            assert.strictEqual(mock.history.get.length, 1);
        }
    });

    it("rejects oversized or wrongly dimensioned image bodies", async () => {
        metadata(manifest());
        mock.onGet(url).reply(200, Buffer.alloc(4 * 1024 * 1024 + 1));
        await assert.rejects(new BilibiliPreviewClient().getFingerprint("BV1xx411c7mD", "123", 300), /budget/);
        mock.reset();
        metadata({ ...manifest(), img_x_size: 17 });
        mock.onGet(url).reply(200, sheet);
        await assert.rejects(new BilibiliPreviewClient().getFingerprint("BV1xx411c7mD", "123", 300), /invalid_preview_image/);
    });

    it("stops before another request when the total byte budget is exhausted", async () => {
        const client = new BilibiliPreviewClient();
        client.downloadedBytes = 12 * 1024 * 1024;
        await assert.rejects(client.getFingerprint("BV1xx411c7mD", "123", 300));
        assert.strictEqual(mock.history.get.length, 0);
    });

    it("uses the configured API fallback and validates page metadata", async () => {
        config.bilibiliFallbackApiURL = "https://cid-fallback.test";
        mock.onGet("https://cid-preview.test/x/player/pagelist?bvid=BV1xx411c7mD").reply(503);
        mock.onGet("https://cid-fallback.test/x/player/pagelist?bvid=BV1xx411c7mD").reply(
            200,
            Buffer.from(JSON.stringify({ code: 0, data: [{ cid: 123, page: 1, duration: 300 }] })),
        );
        const details = await new BilibiliPreviewClient().getVideoPages("BV1xx411c7mD");
        assert.strictEqual(details.page[0].cid, "123");
        assert.deepStrictEqual(
            gate.getCalls().map((call) => call.args[0]),
            ["api", "api", "api", "api"],
        );
        mock.reset();
        mock.onGet().reply(200, Buffer.from(JSON.stringify({ code: 0, data: [{ cid: 123, page: 0, duration: 300 }] })));
        await assert.rejects(new BilibiliPreviewClient().getVideoPages("BV1xx411c7mD"), /invalid_video_metadata/);
    });

    it("uses the configured relay for metadata and snapshots, with no implicit official fallback", async () => {
        config.bilibiliApiURL = " http://relay.example.test:18080/ ";
        config.bilibiliFallbackApiURL = " ";
        const view = "http://relay.example.test:18080/x/player/pagelist?bvid=BV1xx411c7mD";
        const snapshot = "http://relay.example.test:18080/x/player/videoshot?bvid=BV1xx411c7mD&cid=123&index=1";
        mock.onGet(view).reply(200, Buffer.from(JSON.stringify({ code: 0, data: [{ cid: 123, page: 1, duration: 300 }] })));
        mock.onGet(snapshot).reply(200, Buffer.from(JSON.stringify({ code: 0, data: manifest() })));
        mock.onGet(url).reply(200, sheet);
        const client = new BilibiliPreviewClient();
        await client.getVideoPages("BV1xx411c7mD");
        await client.getFingerprint("BV1xx411c7mD", "123", 300);
        assert.deepStrictEqual(
            mock.history.get.map((r) => r.url),
            [view, snapshot, url],
        );
        mock.reset();
        mock.onGet(view).reply(503);
        await assert.rejects(new BilibiliPreviewClient().getVideoPages("BV1xx411c7mD"), /bilibili_api_unavailable/);
        assert.deepStrictEqual(
            mock.history.get.map((r) => r.url),
            [view, view, view],
        );
    });
    it("scopes API proxies and CDN TLS settings without changing other Axios calls", async () => {
        config.cidReplacement.apiProxyURL = "http://127.0.0.1:17891";
        config.bilibiliFallbackApiURL = "https://unused-fallback.test";
        const view = "https://api.bilibili.com/x/player/pagelist?bvid=BV1xx411c7mD";
        const snapshot = "https://api.bilibili.com/x/player/videoshot?bvid=BV1xx411c7mD&cid=123&index=1";
        const defaults = { proxy: axios.defaults.proxy, agent: axios.defaults.httpsAgent };
        const defaultHttpVersion = axios.defaults.httpVersion;
        const env = { ...process.env };
        mock.onGet(view).reply(200, Buffer.from(JSON.stringify({ code: 0, data: [{ cid: 123, page: 1, duration: 300 }] })));
        const m = manifest();
        const binary = Buffer.alloc(m.index.length * 2);
        m.index.forEach((t, i) => binary.writeUInt16BE(t, i * 2));
        mock.onGet(snapshot).reply(
            200,
            Buffer.from(JSON.stringify({ code: 0, data: { ...m, index: [], pvdata: "https://boss.hdslb.com/index.bin" } })),
        );
        mock.onGet("https://boss.hdslb.com/index.bin").reply(200, binary);
        mock.onGet(url).reply(200, sheet);
        mock.onGet("https://other-api.test").reply(200, {});
        const client = new BilibiliPreviewClient();
        await client.getVideoPages("BV1xx411c7mD");
        await client.getFingerprint("BV1xx411c7mD", "123", 300);
        await axios.get("https://other-api.test");
        assert.deepStrictEqual(
            mock.history.get.map((r) => r.url),
            [view, snapshot, "https://boss.hdslb.com/index.bin", url, "https://other-api.test"],
        );
        for (const request of mock.history.get.slice(0, 2)) {
            assert.ok(request.httpsAgent instanceof HttpsProxyAgent);
            assert.strictEqual(request.httpsAgent.proxy.href, "http://127.0.0.1:17891/");
            assert.strictEqual(request.proxy, false);
        }
        for (const request of mock.history.get.slice(2, 4)) {
            assert.strictEqual(request.httpsAgent.options.maxVersion, "TLSv1.2");
            assert.strictEqual(request.httpsAgent.options.keepAlive, false);
            assert.strictEqual(request.proxy, defaults.proxy);
        }
        assert.strictEqual(mock.history.get[4].httpsAgent, defaults.agent);
        assert.strictEqual(mock.history.get[4].proxy, defaults.proxy);
        assert.deepStrictEqual({ proxy: axios.defaults.proxy, agent: axios.defaults.httpsAgent }, defaults);
        assert.deepStrictEqual({ ...process.env }, env);
        assert.strictEqual(axios.defaults.httpVersion, defaultHttpVersion);
        assert.deepStrictEqual(
            mock.history.get.map((request) => request.httpVersion),
            [1, 1, 1, 1, defaultHttpVersion],
        );
        assert.deepStrictEqual(
            gate.getCalls().map((call) => call.args[0]),
            ["api", "api", "cdn", "cdn"],
        );
    });

    it("never falls back to a relay or direct API when the configured proxy fails", async () => {
        config.cidReplacement.apiProxyURL = "http://127.0.0.1:17891";
        config.bilibiliFallbackApiURL = "https://unused-fallback.test";
        mock.onGet().networkError();
        await assert.rejects(new BilibiliPreviewClient().getVideoPages("BV1xx411c7mD"), /bilibili_api_unavailable/);
        assert.strictEqual(mock.history.get.length, 1);
        assert.ok(mock.history.get[0].url.startsWith("https://api.bilibili.com/"));
        assert.strictEqual(mock.history.get[0].proxy, false);
        assert.ok(!cooldown.called);
    });

    it("sends a real CONNECT request to the explicit proxy and respects proxy rejection", async () => {
        mock.restore();
        const requests: string[] = [];
        const server = createServer();
        server.on("connect", (req, socket) => {
            requests.push(req.url);
            socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        config.cidReplacement.apiProxyURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        try {
            await assert.rejects(new BilibiliPreviewClient().getVideoPages("BV1xx411c7mD"), /bilibili_api_unavailable/);
            assert.deepStrictEqual(requests, ["api.bilibili.com:443", "api.bilibili.com:443", "api.bilibili.com:443"]);
            assert.ok(!cooldown.called);
        } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });

    it("rejects invalid proxy configuration without requests or credential disclosure", async () => {
        for (const value of [
            "socks5://127.0.0.1:7890",
            "not-a-url",
            "http://user:secret@localhost/path",
            "http://localhost/?secret=value",
        ]) {
            config.cidReplacement.apiProxyURL = value;
            await assert.rejects(
                new BilibiliPreviewClient().getVideoPages("BV1xx411c7mD"),
                (error: Error) => error.message === "invalid_bilibili_proxy",
            );
        }
        assert.strictEqual(mock.history.get.length, 0);
        assert.ok(!gate.called);
    });

    it("rejects metadata that is not a page array", async () => {
        mock.onGet().reply(200, Buffer.from(JSON.stringify({ code: 0, data: { Card: {} } })));
        await assert.rejects(new BilibiliPreviewClient().getVideoPages("BV1xx411c7mD"), /invalid_video_metadata/);
    });

    it("stops on HTTP risk responses without switching to the fallback", async () => {
        config.cidReplacement.apiProxyURL = "http://127.0.0.1:17891";
        config.bilibiliFallbackApiURL = "https://cid-fallback.test";
        for (const status of [401, 403, 412, 429]) {
            mock.reset();
            cooldown.resetHistory();
            mock.onGet().reply(status, "blocked", { "retry-after": "900" });
            await assert.rejects(new BilibiliPreviewClient().getVideoPages("BV1xx411c7mD"), /bilibili_rate_limited/);
            assert.strictEqual(mock.history.get.length, 1);
            assert.ok(cooldown.calledOnceWithExactly("900"));
        }
    });

    it("stops on JSON risk codes even when the HTTP response succeeds", async () => {
        config.bilibiliFallbackApiURL = "https://cid-fallback.test";
        for (const code of [-101, -352, -401, -403, -412, -509, -799]) {
            mock.reset();
            cooldown.resetHistory();
            mock.onGet().reply(200, Buffer.from(JSON.stringify({ code })));
            await assert.rejects(new BilibiliPreviewClient().getVideoPages("BV1xx411c7mD"), /bilibili_rate_limited/);
            assert.strictEqual(mock.history.get.length, 1);
            assert.ok(cooldown.calledOnce);
        }
    });

    it("also cools down on a CDN risk response", async () => {
        metadata(manifest());
        mock.onGet(url).reply(429);
        await assert.rejects(new BilibiliPreviewClient().getFingerprint("BV1xx411c7mD", "123", 300), /bilibili_rate_limited/);
        assert.ok(cooldown.calledOnce);
        assert.deepStrictEqual(
            gate.getCalls().map((call) => call.args[0]),
            ["api", "cdn"],
        );
    });

    it("does not call either endpoint when the limiter is unavailable", async () => {
        config.bilibiliFallbackApiURL = "https://cid-fallback.test";
        gate.rejects(new rateLimit.BilibiliRequestBlocked("bilibili_rate_limit_unavailable"));
        await assert.rejects(new BilibiliPreviewClient().getVideoPages("BV1xx411c7mD"), /bilibili_rate_limit_unavailable/);
        assert.strictEqual(mock.history.get.length, 0);
        assert.ok(gate.calledOnce);
    });

    it("uses the existing report deadline while waiting, without a late outbound request", async () => {
        const controller = new AbortController();
        sandbox.stub(AbortSignal, "timeout").returns(controller.signal);
        gate.callsFake(
            (_kind: string, signal: AbortSignal) =>
                new Promise((_resolve, reject) => {
                    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
                }),
        );
        const request = new BilibiliPreviewClient().getVideoPages("BV1xx411c7mD");
        controller.abort();
        await assert.rejects(request, /bilibili_api_unavailable/);
        assert.strictEqual(mock.history.get.length, 0);
        assert.ok(gate.calledOnce);
    });

    it("recovers a temporary CDN failure with one separately paced request", async () => {
        metadata(manifest());
        mock.onGet(url).replyOnce(503);
        mock.onGet(url).reply(200, sheet);
        const result = await new BilibiliPreviewClient().getFingerprint("BV1xx411c7mD", "123", 300);
        assert.strictEqual(result.frames.length, 60);
        assert.deepStrictEqual(
            gate.getCalls().map((call) => call.args[0]),
            ["api", "cdn", "cdn"],
        );
        assert.ok(mock.history.get[2].httpsAgent);
        assert.strictEqual(mock.history.get[2].httpsAgent.options.keepAlive, false);
        assert.ok(!cooldown.called);
    });

    it("bounds a trickling response and recovers without waiting for the report deadline", async () => {
        mock.restore();
        const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
        sandbox.stub(AbortSignal, "timeout").callsFake((ms) => originalTimeout(ms === 10000 ? 70 : ms));
        let requests = 0;
        const server = createServer((_request, response) => {
            if (++requests === 1) {
                response.writeHead(200);
                const timer = setInterval(() => response.write("x"), 10);
                response.on("close", () => clearInterval(timer));
            } else response.end("recovered");
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        try {
            const client = new BilibiliPreviewClient();
            const started = Date.now();
            const result = await (client as any).fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/slow`, 1024);
            assert.strictEqual(result.toString(), "recovered");
            assert.strictEqual(requests, 2);
            assert.ok(Date.now() - started < 3000);
            assert.strictEqual((client as any).reservedBytes, 1024 + result.length);
        } finally {
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });

    it("stops after three failed CDN attempts", async () => {
        metadata(manifest());
        mock.onGet(url).reply(503);
        await assert.rejects(new BilibiliPreviewClient().getFingerprint("BV1xx411c7mD", "123", 300));
        assert.strictEqual(mock.history.get.filter((request) => request.url === url).length, 3);
        assert.ok(!cooldown.called);
    });

    it("recovers on the third CDN attempt through fresh fallback connections", async () => {
        config.cidReplacement.cdnFallbackProxyURL = "http://127.0.0.1:17893";
        metadata(manifest());
        mock.onGet(url).replyOnce(503);
        mock.onGet(url).replyOnce(502);
        mock.onGet(url).reply(200, sheet);
        const result = await new BilibiliPreviewClient().getFingerprint("BV1xx411c7mD", "123", 300);
        assert.strictEqual(result.frames.length, 60);
        const requests = mock.history.get.filter((request) => request.url === url);
        assert.strictEqual(requests.length, 3);
        assert.ok(requests[1].httpsAgent instanceof HttpsProxyAgent);
        assert.ok(requests[2].httpsAgent instanceof HttpsProxyAgent);
        assert.notStrictEqual(requests[1].httpsAgent, requests[2].httpsAgent);
        assert.deepStrictEqual(
            gate.getCalls().map((call) => call.args[0]),
            ["api", "cdn", "cdn", "cdn"],
        );
        assert.ok(!cooldown.called);
    });

    it("recovers API requests on the third separately paced attempt", async () => {
        config.cidReplacement.apiProxyURL = "http://127.0.0.1:17891";
        mock.onGet().replyOnce(503);
        mock.onGet().replyOnce(502);
        mock.onGet().reply(200, Buffer.from(JSON.stringify({ code: 0, data: [{ cid: 123, page: 1, duration: 300 }] })));
        const result = await new BilibiliPreviewClient().getVideoPages("BV1xx411c7mD");
        assert.strictEqual(result.page[0].cid, "123");
        assert.strictEqual(mock.history.get.length, 3);
        assert.ok(mock.history.get.every((request) => request.httpsAgent instanceof HttpsProxyAgent && request.proxy === false));
        assert.deepStrictEqual(
            gate.getCalls().map((call) => call.args[0]),
            ["api", "api", "api"],
        );
    });

    it("uses a separate CDN proxy only for a transient download retry", async () => {
        config.cidReplacement.cdnFallbackProxyURL = "http://127.0.0.1:17893";
        metadata(manifest());
        mock.onGet(url).replyOnce(503);
        mock.onGet(url).reply(200, sheet);
        const result = await new BilibiliPreviewClient().getFingerprint("BV1xx411c7mD", "123", 300);
        assert.strictEqual(result.frames.length, 60);
        assert.strictEqual(mock.history.get[1].httpsAgent.options.maxVersion, "TLSv1.2");
        assert.strictEqual(mock.history.get[1].proxy, axios.defaults.proxy);
        assert.ok(mock.history.get[2].httpsAgent instanceof HttpsProxyAgent);
        assert.strictEqual(mock.history.get[2].httpsAgent.proxy.href, "http://127.0.0.1:17893/");
        assert.strictEqual(mock.history.get[2].proxy, false);
        assert.strictEqual(mock.history.get[1].httpsAgent.options.maxVersion, "TLSv1.2");
        assert.strictEqual(mock.history.get[2].httpVersion, 1);
        assert.strictEqual(mock.history.get[2].transport, undefined);
        assert.ok(!cooldown.called);
    });

    it("never switches CDN exits after a risk response", async () => {
        config.cidReplacement.cdnFallbackProxyURL = "http://127.0.0.1:17893";
        metadata(manifest());
        mock.onGet(url).reply(412);
        await assert.rejects(new BilibiliPreviewClient().getFingerprint("BV1xx411c7mD", "123", 300), /bilibili_rate_limited/);
        assert.strictEqual(mock.history.get.filter((request) => request.url === url).length, 1);
        assert.ok(cooldown.calledOnce);
    });

    it("rejects an invalid CDN fallback configuration without exposing credentials", async () => {
        config.cidReplacement.cdnFallbackProxyURL = "http://user:secret@localhost/path";
        metadata(manifest());
        mock.onGet(url).reply(503);
        await assert.rejects(
            new BilibiliPreviewClient().getFingerprint("BV1xx411c7mD", "123", 300),
            (error: Error) => error.message === "invalid_bilibili_cdn_proxy",
        );
        assert.strictEqual(mock.history.get.filter((request) => request.url === url).length, 1);
    });

    it("retries a malformed TLS record through the configured CDN fallback", async () => {
        config.cidReplacement.cdnFallbackProxyURL = "http://127.0.0.1:17893";
        metadata(manifest());
        mock.onGet(url).replyOnce(() => Promise.reject(new AxiosError("bad record", "ERR_SSL_BAD_RECORD_TYPE")));
        mock.onGet(url).reply(200, sheet);
        assert.strictEqual((await new BilibiliPreviewClient().getFingerprint("BV1xx411c7mD", "123", 300)).frames.length, 60);
        assert.strictEqual(mock.history.get[1].httpsAgent.options.maxVersion, "TLSv1.2");
        assert.strictEqual(mock.history.get[2].transport, undefined);
        assert.ok(mock.history.get[2].httpsAgent instanceof HttpsProxyAgent);
        assert.notStrictEqual(mock.history.get[2].httpsAgent.options.rejectUnauthorized, false);
        assert.ok(!cooldown.called);
    });

    it("allows restoring the Node TLS default only for CDN connections", async () => {
        config.cidReplacement.cdnTLSMaxVersion = "";
        metadata(manifest());
        mock.onGet(url).reply(200, sheet);
        await new BilibiliPreviewClient().getFingerprint("BV1xx411c7mD", "123", 300);
        assert.strictEqual(mock.history.get[1].httpsAgent.options.maxVersion, undefined);
        assert.notStrictEqual(mock.history.get[1].httpsAgent.options.rejectUnauthorized, false);
    });

    it("rejects invalid CDN TLS configuration before sending a CDN request", async () => {
        (config.cidReplacement as any).cdnTLSMaxVersion = "TLSv1";
        metadata(manifest());
        await assert.rejects(new BilibiliPreviewClient().getFingerprint("BV1xx411c7mD", "123", 300), /invalid_cdn_tls_version/);
        assert.strictEqual(mock.history.get.length, 1);
    });

    it("applies CDN TLS limits to the tunnel destination without changing API connections", async () => {
        config.cidReplacement.apiProxyURL = "http://127.0.0.1:17891";
        config.cidReplacement.cdnFallbackProxyURL = "http://127.0.0.1:17893";
        const connect = sandbox.stub(HttpsProxyAgent.prototype, "connect").resolves({} as any);
        mock.onGet("https://api.bilibili.com/x/player/videoshot?bvid=BV1xx411c7mD&cid=123&index=1").reply(
            200,
            Buffer.from(JSON.stringify({ code: 0, data: manifest() })),
        );
        mock.onGet(url).replyOnce(503);
        mock.onGet(url).reply(200, sheet);
        await new BilibiliPreviewClient().getFingerprint("BV1xx411c7mD", "123", 300);
        await mock.history.get[0].httpsAgent.connect({} as any, { secureEndpoint: true, host: "api.bilibili.com", port: 443 } as any);
        await mock.history.get[2].httpsAgent.connect({} as any, { secureEndpoint: true, host: "bimp.hdslb.com", port: 443 } as any);
        assert.strictEqual((connect.firstCall.args[1] as any).maxVersion, undefined);
        assert.strictEqual((connect.secondCall.args[1] as any).maxVersion, "TLSv1.2");
        assert.notStrictEqual((connect.secondCall.args[1] as any).rejectUnauthorized, false);
    });
});
