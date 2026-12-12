import assert from "assert";
import axios from "axios";
import MockAdapter from "axios-mock-adapter";
import { config } from "../../src/config";
import { BilibiliVideoDetailView } from "../../src/types/bilibiliViewApi.model";
import { ApiQueue } from "../../src/service/api/ApiRateQueue";
import { BilibiliAPI, BilibiliApiError } from "../../src/service/api/bilibiliApi";

const videoID = "BV1FallbackTest";
const primaryApiURL = "https://primary.bilibili.test";
const fallbackApiURL = "http://100.64.0.2:18080";
const viewPath = "/x/web-interface/view";

function videoDetail(title: string, cid: number): BilibiliVideoDetailView {
    return {
        bvid: videoID,
        title,
        cid,
        owner: { mid: 1, name: "Uploader" },
        pages: [{ cid, page: 1, part: title, duration: 100 }],
    } as BilibiliVideoDetailView;
}

describe("Bilibili API regional fallback", () => {
    const originalPrimaryApiURL = config.bilibiliApiURL;
    const originalFallbackApiURL = config.bilibiliFallbackApiURL;
    const originalCidProxy = config.cidReplacement.apiProxyURL;
    const originalApiQueue = BilibiliAPI.apiQueue;
    let mock: MockAdapter;

    beforeEach(() => {
        config.cidReplacement.apiProxyURL = "http://127.0.0.1:17891";
        config.bilibiliApiURL = primaryApiURL;
        config.bilibiliFallbackApiURL = fallbackApiURL;
        BilibiliAPI.apiQueue = new ApiQueue(0, 1);
        mock = new MockAdapter(axios, { onNoMatch: "throwException" });
    });

    afterEach(() => {
        config.cidReplacement.apiProxyURL = originalCidProxy;
        mock.restore();
        config.bilibiliApiURL = originalPrimaryApiURL;
        config.bilibiliFallbackApiURL = originalFallbackApiURL;
        BilibiliAPI.apiQueue = originalApiQueue;
    });

    it("uses the primary API without contacting the fallback when primary succeeds", async () => {
        mock.onGet(`${primaryApiURL}${viewPath}`).reply(200, {
            code: 0,
            message: "OK",
            data: videoDetail("Primary", 101),
        });

        const result = await BilibiliAPI.getVideoDetailView(videoID);

        assert.strictEqual(result.title, "Primary");
        assert.strictEqual(mock.history.get[0].httpsAgent, axios.defaults.httpsAgent);
        assert.strictEqual(mock.history.get[0].proxy, axios.defaults.proxy);
        assert.strictEqual(result.cid, 101);
        assert.deepStrictEqual(
            mock.history.get.map((request) => request.url),
            [`${primaryApiURL}${viewPath}`],
        );
    });

    it("uses the fallback when the primary API returns a regional error", async () => {
        mock.onGet(`${primaryApiURL}${viewPath}`).reply(200, { code: -404, message: "啥都木有" });
        mock.onGet(`${fallbackApiURL}${viewPath}`).reply(200, {
            code: 0,
            message: "OK",
            data: videoDetail("Fallback", 202),
        });

        const result = await BilibiliAPI.getVideoDetailView(videoID);

        assert.strictEqual(result.title, "Fallback");
        assert.strictEqual(result.cid, 202);
        assert.deepStrictEqual(
            mock.history.get.map((request) => request.url),
            [`${primaryApiURL}${viewPath}`, `${fallbackApiURL}${viewPath}`],
        );
    });

    it("uses the fallback when the primary transport fails", async () => {
        mock.onGet(`${primaryApiURL}${viewPath}`).networkError();
        mock.onGet(`${fallbackApiURL}${viewPath}`).reply(200, {
            code: 0,
            message: "OK",
            data: videoDetail("Fallback after network error", 303),
        });

        const result = await BilibiliAPI.getVideoDetailView(videoID);

        assert.strictEqual(result.cid, 303);
        assert.strictEqual(mock.history.get.length, 2);
    });

    it("reports both attempts when the primary and fallback APIs fail", async () => {
        mock.onGet(`${primaryApiURL}${viewPath}`).reply(200, { code: -404, message: "primary unavailable" });
        mock.onGet(`${fallbackApiURL}${viewPath}`).reply(200, { code: -404, message: "fallback unavailable" });

        await assert.rejects(BilibiliAPI.getVideoDetailView(videoID), (error: BilibiliApiError) => {
            assert.ok(error instanceof BilibiliApiError);
            assert.deepStrictEqual(error.attempts, [
                { route: "primary", code: -404, message: "primary unavailable" },
                { route: "fallback", code: -404, message: "fallback unavailable" },
            ]);
            return true;
        });
    });

    it("does not retry when the fallback is disabled", async () => {
        config.bilibiliFallbackApiURL = "";
        mock.onGet(`${primaryApiURL}${viewPath}`).reply(200, { code: -404, message: "not found" });

        await assert.rejects(BilibiliAPI.getVideoDetailView(videoID), BilibiliApiError);
        assert.strictEqual(mock.history.get.length, 1);
    });

    it("uses a relay as the sole configured API without any implicit official fallback", async () => {
        config.bilibiliApiURL = fallbackApiURL;
        config.bilibiliFallbackApiURL = "";
        mock.onGet(`${fallbackApiURL}${viewPath}`).reply(200, { code: 0, data: videoDetail("Relay", 202) });
        assert.strictEqual((await BilibiliAPI.getVideoDetailView(videoID)).cid, 202);
        mock.reset();
        mock.onGet(`${fallbackApiURL}${viewPath}`).reply(503);
        await assert.rejects(BilibiliAPI.getVideoDetailView(videoID), BilibiliApiError);
        assert.deepStrictEqual(
            mock.history.get.map((r) => r.url),
            [`${fallbackApiURL}${viewPath}`],
        );
    });
});
