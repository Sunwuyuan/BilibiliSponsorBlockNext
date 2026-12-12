import assert from "assert";
import { client } from "../utils/httpClient";
import redis from "../../src/service/redis/redis";
import { config } from "../../src/config";
import { genRandom } from "../utils/getRandom";
import { getEtag } from "../../src/middleware/etag";
import { skipSegmentsHashKey, videoLabelsHashKey, videoLabelsKey } from "../../src/service/redis/redisKeys";
import { Service, VideoID, VideoIDHash } from "../../src/types/segments.model";
import { getHash } from "../../src/utils/HashCacheUtil";
import sinon from "sinon";
import * as SegmentRepository from "../../src/dao/segmentRepository";
import { videoID, prefix, service, insert, useMultiPartFixture } from "../utils/multiPartSegments";
import { invalidateSegmentCaches } from "../../src/service/segment/segmentCache";
import { db } from "../../src/databases/databases";

const validateEtag = (expected: string, actual: string): boolean => {
    const [actualHashType, actualHashKey, actualService] = actual.split(";");
    const [expectedHashType, expectedHashKey, expectedService] = expected.split(";");
    return actualHashType === expectedHashType && actualHashKey === expectedHashKey && actualService === expectedService;
};

describe("ETag cache failure fallback", () => {
    useMultiPartFixture();
    const headers = { "If-None-Match": `"skipSegments;${videoID};YouTube;12345"` };
    const params = { videoID, cid: "1" };

    it("returns actual segments when Redis fails during conditional request validation", async () => {
        await insert("etag-fallback-segment", "1", 100, 1);
        const failure = sinon.stub(redis, "getWithCache").rejects(new Error("Redis unavailable"));
        try {
            const response = await client.get("/api/skipSegments", { params, headers });
            assert.strictEqual(response.status, 200);
            assert.strictEqual(response.data.length, 1);
            assert.strictEqual(response.data[0].UUID, "etag-fallback-segment");
            assert.strictEqual(response.headers.etag, undefined);
        } finally {
            failure.restore();
        }
    });

    it("still returns an error when both Redis and the actual database query fail", async () => {
        const redisFailure = sinon.stub(redis, "getWithCache").rejects(new Error("Redis unavailable"));
        const dbFailure = sinon.stub(SegmentRepository, "findSegmentsByHashPrefix").rejects(new Error("Database unavailable"));
        try {
            const response = await client.get("/api/skipSegments", { params, headers, validateStatus: () => true });
            assert.strictEqual(response.status, 500);
            sinon.assert.calledOnce(dbFailure);
        } finally {
            redisFailure.restore();
            dbFailure.restore();
        }
    });

    it("ignores an incomplete recognised ETag and continues the query", async () => {
        await insert("etag-malformed-segment", "1", 100, 1);
        const response = await client.get("/api/skipSegments", { params, headers: { "If-None-Match": '"skipSegments"' } });
        assert.strictEqual(response.status, 200);
        assert.strictEqual(response.data[0].UUID, "etag-malformed-segment");
    });

    it("preserves wildcard conditional GET behavior for an existing representation", async () => {
        await insert("etag-wildcard-segment", "1", 100, 1);
        const response = await client.get("/api/skipSegments", { params, headers: { "If-None-Match": "*" } });
        assert.strictEqual(response.status, 304);
        assert.strictEqual(response.data, "");
    });

    for (const tag of [
        'W/"skipSegments;test;YouTube;1"',
        '"unknown;test;YouTube;1"',
        '"skipSegments;;YouTube;1"',
        '"skipSegments;test;YouTube;not-a-number"',
    ]) {
        it(`continues the actual query for unsupported or malformed condition ${tag}`, async () => {
            await insert("etag-edge-segment", "1", 100, 1);
            const response = await client.get("/api/skipSegments", { params, headers: { "If-None-Match": tag } });
            assert.strictEqual(response.status, 200);
            assert.strictEqual(response.data[0].UUID, "etag-edge-segment");
        });
    }

    it("returns 304 for the same request, then returns changed data after invalidation", async () => {
        await insert("etag-updated-segment", "1", 100, 1);
        await client.get("/api/skipSegments", { params });
        const etag = await getEtag("skipSegments", videoID, service);
        assert.strictEqual((await client.get("/api/skipSegments", { params, headers: { "If-None-Match": etag } })).status, 304);
        await db.prepare("run", `UPDATE "sponsorTimes" SET "votes" = 4 WHERE "UUID" = 'etag-updated-segment'`);
        await invalidateSegmentCaches({ videoID, service });
        const response = await client.get("/api/skipSegments", { params, headers: { "If-None-Match": etag } });
        assert.strictEqual(response.status, 200);
        assert.strictEqual(response.data[0].votes, 4);
    });

    it("also falls back to database data for a hash-prefix request during cache failure", async () => {
        await insert("etag-prefix-segment", "1", 100, 1);
        const failure = sinon.stub(redis, "getWithCache").rejects(new Error("Redis unavailable"));
        try {
            const response = await client.get(`/api/skipSegments/${prefix}`, {
                headers: { "If-None-Match": `"skipSegmentsHash;${prefix};YouTube;12345"` },
            });
            assert.strictEqual(response.status, 200);
            assert.strictEqual(response.data[0].segments[0].UUID, "etag-prefix-segment");
        } finally {
            failure.restore();
        }
    });
});

describe("eTag", () => {
    before(function () {
        if (!config.redis?.enabled) this.skip();
    });

    const endpoint = "/etag";
    it("Should reject weak etag", () => {
        const etagKey = `W/test-etag-${genRandom()}`;
        return client.get(endpoint, { headers: { "If-None-Match": etagKey } }).then((res) => assert.strictEqual(res.status, 404));
    });
});

describe("304 etag validation", () => {
    before(function () {
        if (!config.redis?.enabled) this.skip();
    });

    const endpoint = "/etag";
    for (const hashType of ["skipSegments", "skipSegmentsHash", "videoLabel", "videoLabelHash"] as const) {
        it(`${hashType} etag should return 304`, async () => {
            const hashKey =
                hashType === "videoLabelHash" ? getHash(`${genRandom()}${hashType}`, 1).substring(0, 4) : `${genRandom}${hashType}`;
            const prefix = (hashType === "skipSegments" ? getHash(hashKey, 1).substring(0, 4) : hashKey) as VideoIDHash;
            const redisKey =
                hashType === "skipSegments" || hashType === "skipSegmentsHash"
                    ? skipSegmentsHashKey(prefix, Service.YouTube)
                    : hashType === "videoLabel"
                      ? videoLabelsKey(hashKey as VideoID, Service.YouTube)
                      : videoLabelsHashKey(prefix, Service.YouTube);
            await redis.setEx(redisKey, 8400, "test");
            const etagKey = await getEtag(hashType, hashKey as VideoID, Service.YouTube);

            const res = await client.get(endpoint, { headers: { "If-None-Match": etagKey } });
            assert.strictEqual(res.status, 304);
            const etag = res.headers?.etag ?? "";
            assert.ok(validateEtag(etagKey, etag));
        });
    }

    it("long videoLabelHash etag should follow the shared candidate cache", async () => {
        const hashKey = getHash(genRandom(), 1).substring(0, 5) as VideoIDHash;
        await redis.setEx(skipSegmentsHashKey(hashKey, Service.YouTube), 8400, "test");
        const etagKey = await getEtag("videoLabelHash", hashKey, Service.YouTube);

        const res = await client.get(endpoint, { headers: { "If-None-Match": etagKey } });
        assert.strictEqual(res.status, 304);
        assert.ok(validateEtag(etagKey, res.headers?.etag ?? ""));
    });

    it(`other etag type should not return 304`, () => {
        const etagKey = `"invalidHashType;${genRandom};YouTube;${Date.now()}"`;
        return client.get(endpoint, { headers: { "If-None-Match": etagKey } }).then((res) => {
            assert.strictEqual(res.status, 404);
        });
    });

    it(`outdated etag type should not return 304`, async () => {
        const hashKey = `${genRandom}outdated`;
        const prefix = getHash(hashKey, 1).substring(0, 4) as VideoIDHash;
        await redis.setEx(skipSegmentsHashKey(prefix, Service.YouTube), 8400, "new-value");
        const etagKey = `"skipSegments;${hashKey};YouTube;5000"`;

        const res = await client.get(endpoint, { headers: { "If-None-Match": etagKey } });
        assert.strictEqual(res.status, 404);
    });
});
