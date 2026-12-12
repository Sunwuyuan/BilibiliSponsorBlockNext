import assert from "assert";
import axios from "axios";
import MockAdapter from "axios-mock-adapter";
import { Response } from "express";
import {
    CloudflareCachePurger,
    getSegmentCacheTag,
    setSegmentCacheHeaders,
} from "../../src/service/cloudflareCache";
import { CloudflareCacheConfig } from "../../src/types/config.model";
import { VideoIDHash } from "../../src/types/segments.model";

describe("Cloudflare cache purge", () => {
    const purgeConfig: CloudflareCacheConfig = {
        enabled: true,
        zoneId: "test-zone",
        apiToken: "test-token",
        purgeBatchSize: 100,
        purgeBatchDelayMs: 60000,
        purgeMinIntervalMs: 0,
        purgeRetryMs: 60000,
    };

    it("Should use the first four lowercase hash characters as the shared cache tag", () => {
        assert.strictEqual(getSegmentCacheTag("AbCd1234" as VideoIDHash), "sb-segments-abcd");
    });

    it("Should set browser, edge and shared tag headers together", () => {
        const headers: Record<string, string> = {};
        const response = {
            set(name: string, value: string) {
                headers[name] = value;
                return this;
            },
        } as unknown as Response;

        setSegmentCacheHeaders(response, "AbCd1234" as VideoIDHash);

        assert.deepStrictEqual(headers, {
            "Cache-Control": "no-cache",
            "Cloudflare-CDN-Cache-Control": "public, max-age=300, stale-while-revalidate=60",
            "Cache-Tag": "sb-segments-abcd",
        });
    });

    it("Should deduplicate tags and purge them in one request", async () => {
        const mock = new MockAdapter(axios, { onNoMatch: "throwException" });
        mock.onPost("https://api.cloudflare.com/client/v4/zones/test-zone/purge_cache").reply((request) => {
            assert.strictEqual(request.headers.Authorization, "Bearer test-token");
            assert.deepStrictEqual(JSON.parse(request.data), {
                tags: ["sb-segments-abcd", "sb-segments-1234"],
            });
            return [200, { success: true }];
        });

        const purger = new CloudflareCachePurger(purgeConfig);
        purger.enqueue("abcdef" as VideoIDHash);
        purger.enqueue("abcd00" as VideoIDHash);
        purger.enqueue("123456" as VideoIDHash);
        await purger.flush();

        assert.strictEqual(mock.history.post.length, 1);
        mock.restore();
    });

    it("Should put failed purge tags back into the next batch", async () => {
        const mock = new MockAdapter(axios, { onNoMatch: "throwException" });
        mock.onPost("https://api.cloudflare.com/client/v4/zones/test-zone/purge_cache")
            .replyOnce(500, { success: false })
            .onPost("https://api.cloudflare.com/client/v4/zones/test-zone/purge_cache")
            .reply(200, { success: true });

        const purger = new CloudflareCachePurger(purgeConfig);
        purger.enqueue("abcdef" as VideoIDHash);
        await purger.flush();
        await purger.flush();

        assert.strictEqual(mock.history.post.length, 2);
        assert.deepStrictEqual(JSON.parse(mock.history.post[1].data), { tags: ["sb-segments-abcd"] });
        mock.restore();
    });
});
