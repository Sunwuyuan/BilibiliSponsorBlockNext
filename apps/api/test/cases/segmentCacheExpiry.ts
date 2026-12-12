import assert from "assert";
import redis from "../../src/service/redis/redis";
import { skipSegmentsHashKey } from "../../src/service/redis/redisKeys";
import { getSegmentsByHash } from "../../src/service/segment/segmentCache";
import { prefix, service, insert, useMultiPartFixture } from "../utils/multiPartSegments";

describe("segmentCacheExpiry", () => {
    useMultiPartFixture();

    it("sets a finite five-minute expiry on candidate caches", async () => {
        await insert("multipart-ttl", "1", 100, 1);
        await getSegmentsByHash(prefix, service);
        const ttl = Number(await redis.sendCommand(["TTL", skipSegmentsHashKey(prefix, service)]));
        assert.ok(ttl > 0 && ttl <= 300, `unexpected cache TTL: ${ttl}`);
    });
});
