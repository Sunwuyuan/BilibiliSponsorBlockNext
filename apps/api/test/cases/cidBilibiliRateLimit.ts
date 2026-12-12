import assert from "assert";
import axios from "axios";
import MockAdapter from "axios-mock-adapter";
import sinon from "sinon";
import { config } from "../../src/config";
import redis from "../../src/service/redis/redis";
import { BilibiliPreviewClient } from "../../src/service/cid/bilibiliPreview";
import {
    BILIBILI_COOLDOWN_KEY,
    BILIBILI_INTERVAL_KEYS,
    coolDownBilibiliRequests,
    waitForBilibiliRequest,
} from "../../src/service/cid/bilibiliRateLimit";

describe("CID Bilibili outbound pacing", function () {
    this.timeout(15000);
    const sandbox = sinon.createSandbox();
    let mock: MockAdapter;
    const clear = async () => {
        for (const key of [BILIBILI_COOLDOWN_KEY, ...Object.values(BILIBILI_INTERVAL_KEYS)]) await redis.del(key);
    };
    beforeEach(async () => {
        await clear();
        mock = new MockAdapter(axios);
    });
    afterEach(async () => {
        sandbox.restore();
        mock.restore();
        await clear();
    });

    it("spaces metadata requests from different client instances by eight seconds", async () => {
        const starts: number[] = [];
        mock.onGet().reply(() => {
            starts.push(performance.now());
            return [200, Buffer.from(JSON.stringify({ code: 0, data: [{ cid: 123, page: 1, duration: 300 }] }))];
        });
        await new BilibiliPreviewClient().getVideoPages("BV1xx411c7mD");
        await new BilibiliPreviewClient().getVideoPages("BV1xx411c7mE");
        assert.strictEqual(starts.length, 2);
        assert.ok(starts[1] - starts[0] >= 7900, `Requests only ${starts[1] - starts[0]}ms apart`);
    });

    it("atomically admits only one concurrent caller and aborts the others", async () => {
        const controllers = Array.from({ length: 5 }, () => new AbortController());
        let admitted = 0;
        const pending = controllers.map((controller) =>
            waitForBilibiliRequest("api", controller.signal).then(() => {
                admitted++;
                controllers.forEach((other) => {
                    if (other !== controller) other.abort();
                });
            }),
        );
        const results = await Promise.allSettled(pending);
        assert.strictEqual(admitted, 1);
        assert.strictEqual(results.filter((r) => r.status === "fulfilled").length, 1);
        assert.ok(Number(await redis.sendCommand(["PTTL", BILIBILI_INTERVAL_KEYS.api])) > 0);
    });

    it("paces CDN requests separately at half-second intervals", async () => {
        await waitForBilibiliRequest("api", new AbortController().signal);
        await waitForBilibiliRequest("cdn", new AbortController().signal);
        const start = performance.now();
        await waitForBilibiliRequest("cdn", new AbortController().signal);
        assert.ok(performance.now() - start >= 400);
        assert.ok(Number(await redis.sendCommand(["PTTL", BILIBILI_INTERVAL_KEYS.api])) > 6000);
    });

    it("shares cooldown across new reports and blocks them before HTTP", async () => {
        mock.onGet().reply(412);
        await assert.rejects(new BilibiliPreviewClient().getVideoPages("BV1xx411c7mD"), /bilibili_rate_limited/);
        await assert.rejects(new BilibiliPreviewClient().getVideoPages("BV1xx411c7mE"), /bilibili_rate_limited/);
        await assert.rejects(waitForBilibiliRequest("cdn", new AbortController().signal), /bilibili_rate_limited/);
        assert.strictEqual(mock.history.get.length, 1);
        assert.ok(Number(await redis.sendCommand(["PTTL", BILIBILI_COOLDOWN_KEY])) > 590000);
    });

    it("honours longer Retry-After values and never shortens an existing cooldown", async () => {
        await coolDownBilibiliRequests("1200");
        await coolDownBilibiliRequests();
        assert.ok(Number(await redis.sendCommand(["PTTL", BILIBILI_COOLDOWN_KEY])) > 1190000);
        await coolDownBilibiliRequests(new Date(Date.now() + 1800000).toUTCString());
        assert.ok(Number(await redis.sendCommand(["PTTL", BILIBILI_COOLDOWN_KEY])) > 1790000);
    });

    it("uses the ten-minute minimum for missing or invalid Retry-After", async () => {
        for (const value of [undefined, "invalid", "-1", "0", "30"]) {
            await redis.del(BILIBILI_COOLDOWN_KEY);
            await coolDownBilibiliRequests(value);
            const ttl = Number(await redis.sendCommand(["PTTL", BILIBILI_COOLDOWN_KEY]));
            assert.ok(ttl > 590000 && ttl <= 600000);
        }
    });

    it("blocks upstream requests when Redis fails or returns an invalid response", async () => {
        const command = sandbox.stub(redis, "sendCommand").rejects(new Error("offline"));
        await assert.rejects(waitForBilibiliRequest("api", new AbortController().signal), /bilibili_rate_limit_unavailable/);
        await assert.rejects(coolDownBilibiliRequests(), /bilibili_rate_limit_unavailable/);
        command.resolves(null);
        await assert.rejects(waitForBilibiliRequest("api", new AbortController().signal), /bilibili_rate_limit_unavailable/);
    });

    it("does not use the disabled Redis adapter as an unlimited permit", async () => {
        const enabled = config.redis.enabled;
        try {
            config.redis.enabled = false;
            await assert.rejects(waitForBilibiliRequest("api", new AbortController().signal), /bilibili_rate_limit_unavailable/);
        } finally {
            config.redis.enabled = enabled;
        }
    });

    it("cancels an interval wait without sending HTTP or reserving future slots", async () => {
        await waitForBilibiliRequest("api", new AbortController().signal);
        const controller = new AbortController();
        sandbox.stub(AbortSignal, "timeout").returns(controller.signal);
        const waiting = new BilibiliPreviewClient().getVideoPages("BV1xx411c7mD");
        controller.abort();
        await assert.rejects(waiting, /bilibili_api_unavailable/);
        assert.strictEqual(mock.history.get.length, 0);
        assert.strictEqual(await redis.get(BILIBILI_COOLDOWN_KEY), null);
    });
});
