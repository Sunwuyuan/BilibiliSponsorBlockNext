import { db } from "../../src/databases/databases";
import assert from "assert";
import { client } from "../utils/httpClient";
import { getHash } from "../../src/utils/HashCacheUtil";
import { Request, Response } from "express";
import { getVideoLabelsByHash } from "../../src/routes/getVideoLabelByHash";
import * as SegmentCache from "../../src/service/segment/segmentCache";
import { ImportMock } from "ts-mock-imports";
import redis from "../../src/service/redis/redis";
import { skipSegmentsHashKey, videoLabelsHashKey } from "../../src/service/redis/redisKeys";
import { Service, VideoID, VideoIDHash } from "../../src/types/segments.model";

describe("getVideoLabelHash", () => {
    const endpoint = "/api/videoLabels";
    const sameFourPrefix = [
        {
            videoID: "label-prefix-4-67" as VideoID,
            hash: "f127b9761d817b7507cb103b281109e3350d1fd07d61ca462c5ce5f51cb57e45" as VideoIDHash,
        },
        {
            videoID: "label-prefix-4-261" as VideoID,
            hash: "f127fecc7ba0b63620e914c10849860632b8eb25ce7dfb2f9ff539007afe934c" as VideoIDHash,
        },
    ];
    before(async () => {
        const query =
            'INSERT INTO "sponsorTimes" ("videoID", "hashedVideoID", "votes", "locked", "UUID", "userID", "timeSubmitted", "category", "actionType", "hidden", "shadowHidden", "startTime", "endTime", "views") VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0)';
        await db.prepare("run", query, [
            "getLabelHashSponsor",
            getHash("getLabelHashSponsor", 1),
            2,
            0,
            "labelhash01",
            "labeluser",
            0,
            "sponsor",
            "full",
            0,
            0,
        ]);
        await db.prepare("run", query, [
            "getLabelHashEA",
            getHash("getLabelHashEA", 1),
            2,
            0,
            "labelhash02",
            "labeluser",
            0,
            "exclusive_access",
            "full",
            0,
            0,
        ]);
        await db.prepare("run", query, [
            "getLabelHashSelfpromo",
            getHash("getLabelHashSelfpromo", 1),
            2,
            0,
            "labelhash03",
            "labeluser",
            0,
            "selfpromo",
            "full",
            0,
            0,
        ]);
        // priority override
        await db.prepare("run", query, [
            "getLabelHashPriority",
            getHash("getLabelHashPriority", 1),
            2,
            0,
            "labelhash04",
            "labeluser",
            0,
            "sponsor",
            "full",
            0,
            0,
        ]);
        await db.prepare("run", query, [
            "getLabelHashPriority",
            getHash("getLabelHashPriority", 1),
            2,
            0,
            "labelhash05",
            "labeluser",
            0,
            "exclusive_access",
            "full",
            0,
            0,
        ]);
        await db.prepare("run", query, [
            "getLabelHashPriority",
            getHash("getLabelHashPriority", 1),
            2,
            0,
            "labelhash06",
            "labeluser",
            0,
            "selfpromo",
            "full",
            0,
            0,
        ]);
        // locked only
        await db.prepare("run", query, [
            "getLabelHashLocked",
            getHash("getLabelHashLocked", 1),
            2,
            0,
            "labelhash07",
            "labeluser",
            0,
            "sponsor",
            "full",
            0,
            0,
        ]);
        await db.prepare("run", query, [
            "getLabelHashLocked",
            getHash("getLabelHashLocked", 1),
            2,
            0,
            "labelhash08",
            "labeluser",
            0,
            "exclusive_access",
            "full",
            0,
            0,
        ]);
        await db.prepare("run", query, [
            "getLabelHashLocked",
            getHash("getLabelHashLocked", 1),
            2,
            1,
            "labelhash09",
            "labeluser",
            0,
            "selfpromo",
            "full",
            0,
            0,
        ]);
        // hidden segments
        await db.prepare("run", query, [
            "getLabelHashDownvote",
            getHash("getLabelHashDownvote", 1),
            -2,
            0,
            "labelhash10",
            "labeluser",
            0,
            "selfpromo",
            "full",
            0,
            0,
        ]);
        await db.prepare("run", query, [
            "getLabelHashHidden",
            getHash("getLabelHashHidden", 1),
            2,
            0,
            "labelhash11",
            "labeluser",
            0,
            "selfpromo",
            "full",
            1,
            0,
        ]);
        await db.prepare("run", query, [
            "getLabelHashShHidden",
            getHash("getLabelHashShHidden", 1),
            2,
            0,
            "labelhash12",
            "labeluser",
            0,
            "selfpromo",
            "full",
            0,
            1,
        ]);
        await db.prepare("run", query, [
            "getLabelHashMinusOne",
            getHash("getLabelHashMinusOne", 1),
            -1,
            0,
            "labelhash-minus-one",
            "labeluser",
            0,
            "selfpromo",
            "full",
            0,
            0,
        ]);
        // priority override2
        await db.prepare("run", query, [
            "getLabelHashPriority2",
            getHash("getLabelHashPriority2", 1),
            -2,
            0,
            "labelhash13",
            "labeluser",
            0,
            "sponsor",
            "full",
            0,
            0,
        ]);
        await db.prepare("run", query, [
            "getLabelHashPriority2",
            getHash("getLabelHashPriority2", 1),
            2,
            0,
            "labelhash14",
            "labeluser",
            0,
            "exclusive_access",
            "full",
            0,
            0,
        ]);
        await db.prepare("run", query, [
            "getLabelHashPriority2",
            getHash("getLabelHashPriority2", 1),
            2,
            0,
            "labelhash15",
            "labeluser",
            0,
            "selfpromo",
            "full",
            0,
            0,
        ]);

        for (const [index, fixture] of sameFourPrefix.entries()) {
            await db.prepare("run", query, [
                fixture.videoID,
                fixture.hash,
                2,
                0,
                `label-prefix-cache-${index}`,
                "labeluser",
                0,
                index % 2 === 0 ? "sponsor" : "selfpromo",
                "full",
                0,
                0,
            ]);
        }

        await redis.del(skipSegmentsHashKey("f127" as VideoIDHash, Service.YouTube));
        await redis.delPattern(`${videoLabelsHashKey("f127" as VideoIDHash, Service.YouTube)}*`);

        return;
    });

    after(async () => {
        await db.prepare("run", `DELETE FROM "sponsorTimes" WHERE "videoID" IN (?, ?)`, [
            ...sameFourPrefix.map((fixture) => fixture.videoID),
        ]);
        await redis.del(skipSegmentsHashKey("f127" as VideoIDHash, Service.YouTube));
        await redis.delPattern(`${videoLabelsHashKey("f127" as VideoIDHash, Service.YouTube)}*`);
    });

    function validateLabel(data: any, videoID: string) {
        assert.strictEqual(data[0].videoID, videoID);
        assert.strictEqual(data[0].segments.length, 1);
    }

    const get = (videoID: string) => client.get(`${endpoint}/${getHash(videoID, 1).substring(0, 4)}`);

    it("keeps final responses separate for longer prefixes sharing one four-character candidate cache", async () => {
        const firstPrefix = sameFourPrefix[0].hash.substring(0, 5) as VideoIDHash;
        const secondPrefix = sameFourPrefix[1].hash.substring(0, 5) as VideoIDHash;

        const firstResponse = await client.get(`${endpoint}/${firstPrefix}`);
        const secondResponse = await client.get(`${endpoint}/${secondPrefix}`);

        assert.deepStrictEqual(
            firstResponse.data.map((entry: { videoID: string }) => entry.videoID),
            [sameFourPrefix[0].videoID],
        );
        assert.deepStrictEqual(
            secondResponse.data.map((entry: { videoID: string }) => entry.videoID),
            [sameFourPrefix[1].videoID],
        );
        assert.ok(await redis.get(skipSegmentsHashKey("f127" as VideoIDHash, Service.YouTube)));
        assert.strictEqual(await redis.get(videoLabelsHashKey(firstPrefix, Service.YouTube)), null);
        assert.strictEqual(await redis.get(videoLabelsHashKey(secondPrefix, Service.YouTube)), null);
    });

    it("caches the final label response for a four-character prefix", async () => {
        await client.get(`${endpoint}/f127`);

        const cachedResponse = JSON.parse(await redis.get(videoLabelsHashKey("f127" as VideoIDHash, Service.YouTube)));
        assert.deepStrictEqual(Object.keys(cachedResponse[sameFourPrefix[0].videoID].segments[0]).sort(), ["category", "cid"]);
    });

    it("Should be able to get sponsor only label", (done) => {
        const videoID = "getLabelHashSponsor";
        get(videoID)
            .then((res) => {
                assert.strictEqual(res.status, 200);
                const data = res.data;
                validateLabel(data, videoID);
                const result = data[0].segments[0];
                assert.strictEqual(result.category, "sponsor");
                done();
            })
            .catch((err) => done(err));
    });

    it("Should be able to get exclusive access only label", (done) => {
        const videoID = "getLabelHashEA";
        get(videoID)
            .then((res) => {
                assert.strictEqual(res.status, 200);
                const data = res.data;
                validateLabel(data, videoID);
                const result = data[0].segments[0];
                assert.strictEqual(result.category, "exclusive_access");
                done();
            })
            .catch((err) => done(err));
    });

    it("Should be able to get selfpromo only label", (done) => {
        const videoID = "getLabelHashSelfpromo";
        get(videoID)
            .then((res) => {
                assert.strictEqual(res.status, 200);
                const data = res.data;
                validateLabel(data, videoID);
                const result = data[0].segments[0];
                assert.strictEqual(result.category, "selfpromo");
                done();
            })
            .catch((err) => done(err));
    });

    it("Should get only sponsor if multiple segments exist", (done) => {
        const videoID = "getLabelHashPriority";
        get(videoID)
            .then((res) => {
                assert.strictEqual(res.status, 200);
                const data = res.data;
                validateLabel(data, videoID);
                const result = data[0].segments[0];
                assert.strictEqual(result.category, "sponsor");
                done();
            })
            .catch((err) => done(err));
    });

    it("Should override priority if locked", (done) => {
        const videoID = "getLabelHashLocked";
        get(videoID)
            .then((res) => {
                assert.strictEqual(res.status, 200);
                const data = res.data;
                validateLabel(data, videoID);
                const result = data[0].segments[0];
                assert.strictEqual(result.category, "selfpromo");
                done();
            })
            .catch((err) => done(err));
    });

    it("Should get highest priority category", (done) => {
        const videoID = "getLabelHashPriority2";
        get(videoID)
            .then((res) => {
                assert.strictEqual(res.status, 200);
                const data = res.data;
                validateLabel(data, videoID);
                const result = data[0].segments[0];
                assert.strictEqual(result.category, "exclusive_access");
                done();
            })
            .catch((err) => done(err));
    });

    it("Should return an empty array if all submissions are downvoted", (done) => {
        get("getLabelHashDownvote")
            .then((res) => {
                assert.strictEqual(res.status, 200);
                assert.deepStrictEqual(res.data, []);
                done();
            })
            .catch((err) => done(err));
    });

    it("Should include a label with exactly minus one vote", async () => {
        const response = await get("getLabelHashMinusOne");

        assert.strictEqual(response.status, 200);
        assert.strictEqual(response.data.length, 1);
        assert.strictEqual(response.data[0].segments[0].category, "selfpromo");
    });

    it("Should return an empty array if all submissions are hidden", (done) => {
        get("getLabelHashHidden")
            .then((res) => {
                assert.strictEqual(res.status, 200);
                assert.deepStrictEqual(res.data, []);
                done();
            })
            .catch((err) => done(err));
    });

    it("Should return an empty array if all submissions are shadow-hidden", (done) => {
        get("getLabelHashShHidden")
            .then((res) => {
                assert.strictEqual(res.status, 200);
                assert.deepStrictEqual(res.data, []);
                done();
            })
            .catch((err) => done(err));
    });

    it("Should return an empty array if no segment is found", (done) => {
        get("notarealvideo")
            .then((res) => {
                assert.strictEqual(res.status, 200);
                assert.deepStrictEqual(res.data, []);
                done();
            })
            .catch((err) => done(err));
    });

    it("Should get 400 if no videoID passed in", (done) => {
        client
            .get(endpoint)
            .then((res) => {
                assert.strictEqual(res.status, 400);
                done();
            })
            .catch((err) => done(err));
    });

    it("Should return 400 if the hash prefix contains invalid characters", async () => {
        let statusCode = 0;
        let responseBody: unknown;
        const response = {
            status(code: number) {
                statusCode = code;
                return this;
            },
            send(body: unknown) {
                responseBody = body;
                return this;
            },
        } as unknown as Response;

        await getVideoLabelsByHash({ params: { prefix: "zzzz" } } as unknown as Request, response);

        assert.strictEqual(statusCode, 400);
        assert.strictEqual(responseBody, "Hash prefix does not match format requirements.");
    });

    for (const length of [4, 32]) {
        it(`Should accept a hash prefix at the ${length}-character boundary`, async () => {
            let statusCode = 200;
            let responseBody: unknown;
            const response = {
                status(code: number) {
                    statusCode = code;
                    return this;
                },
                json(body: unknown) {
                    responseBody = body;
                    return this;
                },
                set() {
                    return this;
                },
                sendStatus(code: number) {
                    statusCode = code;
                    return this;
                },
            } as unknown as Response;

            await getVideoLabelsByHash(
                {
                    params: { prefix: "a".repeat(length) },
                    query: {},
                    body: {},
                } as unknown as Request,
                response,
            );

            assert.strictEqual(statusCode, 200);
            assert.deepStrictEqual(responseBody, []);
        });
    }

    for (const length of [3, 33]) {
        it(`Should reject a hash prefix outside the boundary at ${length} characters`, async () => {
            const response = await client.get(`${endpoint}/${"a".repeat(length)}`);

            assert.strictEqual(response.status, 400);
        });
    }

    it("Should normalize an uppercase hash prefix", async () => {
        const videoID = "getLabelHashSponsor";
        const prefix = getHash(videoID, 1).substring(0, 4).toUpperCase();
        const response = await client.get(`${endpoint}/${prefix}`);

        assert.strictEqual(response.status, 200);
        assert.ok(response.data.some((entry: { videoID: string }) => entry.videoID === videoID));
    });

    it("Should return 500 if the database query fails", async () => {
        const queryStub = ImportMock.mockFunction(SegmentCache, "getSegmentsByHash");
        queryStub.rejects(new Error("label hash database unavailable"));
        let statusCode = 0;
        const response = {
            sendStatus(code: number) {
                statusCode = code;
                return this;
            },
        } as unknown as Response;

        try {
            await getVideoLabelsByHash(
                {
                    params: { prefix: "dead" },
                    query: {},
                    body: {},
                } as unknown as Request,
                response,
            );
            assert.strictEqual(statusCode, 500);
        } finally {
            queryStub.restore();
        }
    });
});
