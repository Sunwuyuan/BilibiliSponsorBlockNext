import assert from "assert";
import sinon from "sinon";
import { config } from "../../src/config";
import { db, privateDB } from "../../src/databases/databases";
import redis from "../../src/service/redis/redis";
import { skipSegmentsHashKey } from "../../src/service/redis/redisKeys";
import { Service, VideoIDHash } from "../../src/types/segments.model";
import { getHash } from "../../src/utils/HashCacheUtil";
import { client } from "../utils/httpClient";
import { postSkipSegmentJSON } from "../utils/postSkipSegments";

describe("segment submission and query workflows", () => {
    const submitUserID = "segment-workflow-submit-user";
    const voteUserID = "segment-workflow-vip-voter";
    const skipSegmentsEndpoint = "/api/skipSegments";

    const querySegments = (videoID: string, cid?: string) =>
        client.get(skipSegmentsEndpoint, { params: { videoID, ...(cid ? { cid } : {}) } });

    const querySegmentsByHash = (videoID: string) => client.get(`${skipSegmentsEndpoint}/${getHash(videoID, 1).substring(0, 4)}`);

    const insertSegment = async ({
        videoID,
        UUID,
        startTime,
        endTime,
        votes = 0,
        userID = "segment-workflow-owner",
        videoDuration = 4980,
    }: {
        videoID: string;
        UUID: string;
        startTime: number;
        endTime: number;
        votes?: number;
        userID?: string;
        videoDuration?: number;
    }) => {
        await db.prepare(
            "run",
            `INSERT INTO "sponsorTimes"
            ("videoID", "cid", "startTime", "endTime", "votes", "locked", "UUID", "userID", "timeSubmitted", "views", "category", "actionType", "service", "videoDuration", "reputation", "hidden", "shadowHidden", "hashedVideoID", "description")
            VALUES(?, '1', ?, ?, ?, 0, ?, ?, 1, 0, 'sponsor', 'skip', 'YouTube', ?, 0, 0, 0, ?, '')`,
            [videoID, startTime, endTime, votes, UUID, userID, videoDuration, getHash(videoID, 1)],
        );
    };

    before(async () => {
        await db.prepare("run", 'INSERT INTO "vipUsers" ("userID") VALUES (?)', [getHash(voteUserID)]);
    });

    it("makes a submission visible through direct and hash queries after an empty result was cached", async () => {
        const videoID = "workflow-cached-empty-submit";
        const hashPrefix = getHash(videoID, 1).substring(0, 4);
        const cacheKey = skipSegmentsHashKey(hashPrefix as VideoIDHash, Service.YouTube);

        const beforeSubmission = await querySegments(videoID);
        assert.strictEqual(beforeSubmission.status, 200);
        assert.deepStrictEqual(beforeSubmission.data, []);
        assert.notStrictEqual(await redis.get(cacheKey), null);
        const beforeHashSubmission = await querySegmentsByHash(videoID);
        const hashEtag = beforeHashSubmission.headers.etag;
        assert.strictEqual(typeof hashEtag, "string");
        const unchangedHashQuery = await client.get(`${skipSegmentsEndpoint}/${hashPrefix}`, {
            headers: { "If-None-Match": hashEtag },
        });
        assert.strictEqual(unchangedHashQuery.status, 304);

        const submission = await postSkipSegmentJSON({
            videoID,
            cid: "1",
            userID: submitUserID,
            segments: [{ segment: [1, 10], category: "sponsor" }],
        });
        assert.strictEqual(submission.status, 200);
        assert.strictEqual(submission.data.length, 1);
        assert.strictEqual(await redis.get(cacheKey), null);
        assert.strictEqual(await redis.ttl(cacheKey), -2);

        const directQuery = await querySegments(videoID);
        assert.strictEqual(directQuery.status, 200);
        assert.deepStrictEqual(directQuery.data, [
            {
                cid: "1",
                category: "sponsor",
                actionType: "skip",
                segment: [1, 10],
                UUID: submission.data[0].UUID,
                videoDuration: 4980,
                locked: 0,
                votes: 0,
                description: "",
            },
        ]);

        const hashQuery = await client.get(`${skipSegmentsEndpoint}/${hashPrefix}`, {
            headers: { "If-None-Match": hashEtag },
        });
        const queriedVideo = hashQuery.data.find((entry: { videoID: string }) => entry.videoID === videoID);
        assert.strictEqual(hashQuery.status, 200);
        assert.deepStrictEqual(queriedVideo.segments, directQuery.data);

        const privateRows = await privateDB.prepare("all", 'SELECT "videoID", "cid", "service" FROM "sponsorTimes" WHERE "videoID" = ?', [
            videoID,
        ]);
        assert.deepStrictEqual(privateRows, [{ videoID, cid: "1", service: "YouTube" }]);
    });

    it("invalidates direct and hash label caches after submission and vote", async () => {
        const videoID = "workflow-label-cache";
        const labelEndpoint = "/api/videoLabels";
        const hashEndpoint = `${labelEndpoint}/${getHash(videoID, 1).substring(0, 4)}`;

        const beforeDirect = await client.get(labelEndpoint, { params: { videoID } });
        const beforeHash = await client.get(hashEndpoint);
        assert.deepStrictEqual(beforeDirect.data, []);
        assert.deepStrictEqual(beforeHash.data, []);

        const submission = await postSkipSegmentJSON({
            videoID,
            cid: "1",
            userID: submitUserID,
            segments: [{ segment: [0, 0], category: "exclusive_access", actionType: "full" }],
        });
        assert.strictEqual(submission.status, 200);

        const afterDirect = await client.get(labelEndpoint, { params: { videoID } });
        const afterHash = await client.get(hashEndpoint);
        assert.deepStrictEqual(
            afterDirect.data.map((segment: { category: string }) => segment.category),
            ["exclusive_access"],
        );
        assert.deepStrictEqual(
            afterHash.data.flatMap((entry: { videoID: string; segments: unknown[] }) => (entry.videoID === videoID ? entry.segments : [])),
            [{ cid: "1", category: "exclusive_access" }],
        );

        const vote = await client.post("/api/voteOnSponsorTime", null, {
            params: { UUID: submission.data[0].UUID, userID: voteUserID, type: 0 },
        });
        assert.strictEqual(vote.status, 200);

        const afterVoteDirect = await client.get(labelEndpoint, { params: { videoID } });
        const afterVoteHash = await client.get(hashEndpoint);
        assert.deepStrictEqual(afterVoteDirect.data, []);
        assert.deepStrictEqual(afterVoteHash.data, []);
    });

    it("returns fresh direct-query data instead of 304 after a submission invalidates an ETag", async () => {
        const videoID = "workflow-direct-etag-invalidation";
        const firstSubmission = await postSkipSegmentJSON({
            videoID,
            cid: "1",
            userID: submitUserID,
            segments: [{ segment: [1, 10], category: "sponsor" }],
        });
        assert.strictEqual(firstSubmission.status, 200);

        const initialQuery = await querySegments(videoID);
        const etag = initialQuery.headers.etag;
        assert.strictEqual(typeof etag, "string");
        const unchangedQuery = await client.get(skipSegmentsEndpoint, {
            params: { videoID },
            headers: { "If-None-Match": etag },
        });
        assert.strictEqual(unchangedQuery.status, 304);

        const secondSubmission = await postSkipSegmentJSON({
            videoID,
            cid: "1",
            userID: submitUserID,
            segments: [{ segment: [20, 30], category: "intro" }],
        });
        assert.strictEqual(secondSubmission.status, 200);
        const cacheKey = skipSegmentsHashKey(getHash(videoID, 1).substring(0, 4) as VideoIDHash, Service.YouTube);
        assert.strictEqual(await redis.get(cacheKey), null);
        assert.strictEqual(await redis.ttl(cacheKey), -2);

        const changedQuery = await client.get(skipSegmentsEndpoint, {
            params: { videoID },
            headers: { "If-None-Match": etag },
        });
        assert.strictEqual(changedQuery.status, 200);
        assert.deepStrictEqual(
            changedQuery.data.map((segment: { UUID: string }) => segment.UUID),
            [firstSubmission.data[0].UUID, secondSubmission.data[0].UUID],
        );
    });

    it("ignores an existing duplicate while persisting and returning other new segments", async () => {
        const videoID = "workflow-mixed-duplicate-submit";
        const duplicate = { segment: [10, 20], category: "sponsor" };
        const newSegment = { segment: [30, 40], category: "intro" };

        const firstSubmission = await postSkipSegmentJSON({
            videoID,
            cid: "1",
            userID: submitUserID,
            segments: [duplicate],
        });
        const mixedSubmission = await postSkipSegmentJSON({
            videoID,
            cid: "1",
            userID: submitUserID,
            segments: [duplicate, newSegment],
        });

        assert.strictEqual(firstSubmission.status, 200);
        assert.strictEqual(mixedSubmission.status, 200);
        assert.deepStrictEqual(
            mixedSubmission.data.map((segment: { category: string; segment: number[] }) => ({
                category: segment.category,
                segment: segment.segment,
            })),
            [newSegment],
        );

        const publicCount = await db.prepare("get", 'SELECT count(*) AS "count" FROM "sponsorTimes" WHERE "videoID" = ?', [videoID]);
        const privateCount = await privateDB.prepare("get", 'SELECT count(*) AS "count" FROM "sponsorTimes" WHERE "videoID" = ?', [
            videoID,
        ]);
        assert.strictEqual(publicCount.count, 2);
        assert.strictEqual(privateCount.count, 2);

        const query = await querySegments(videoID);
        assert.deepStrictEqual(
            query.data.map((segment: { category: string; segment: number[] }) => ({
                category: segment.category,
                segment: segment.segment,
            })),
            [duplicate, newSegment],
        );
    });

    it("returns submissions from both cids together and filters them individually", async () => {
        const videoID = "workflow-multi-page-video";
        const first = await postSkipSegmentJSON({
            videoID,
            cid: "1",
            userID: "segment-workflow-cid-one",
            segments: [{ segment: [100, 110], category: "sponsor" }],
        });
        const second = await postSkipSegmentJSON({
            videoID,
            cid: "2",
            userID: "segment-workflow-cid-two",
            segments: [{ segment: [200, 210], category: "intro" }],
        });

        assert.strictEqual(first.status, 200);
        assert.strictEqual(second.status, 200);

        const allCids = await querySegments(videoID);
        const secondCid = await querySegments(videoID, "2");
        assert.deepStrictEqual(
            allCids.data.map((segment: { cid: string; category: string }) => ({
                cid: segment.cid,
                category: segment.category,
            })),
            [
                { cid: "1", category: "sponsor" },
                { cid: "2", category: "intro" },
            ],
        );
        assert.deepStrictEqual(
            secondCid.data.map((segment: { cid: string; category: string }) => ({
                cid: segment.cid,
                category: segment.category,
            })),
            [{ cid: "2", category: "intro" }],
        );
    });

    it("invalidates cached grouping after a vote changes which overlapping segment is visible", async () => {
        const videoID = "workflow-vote-query-cache";
        const lowerUUID = "workflow-vote-lower";
        const higherUUID = "workflow-vote-higher";
        await insertSegment({ videoID, UUID: lowerUUID, startTime: 0, endTime: 10, votes: 0 });
        await insertSegment({ videoID, UUID: higherUUID, startTime: 0.5, endTime: 10.5, votes: 2 });
        const groupCacheStub = sinon.stub(config, "useCacheForSegmentGroups").value(true);

        try {
            const beforeVote = await querySegments(videoID);
            assert.deepStrictEqual(
                beforeVote.data.map((segment: { UUID: string }) => segment.UUID),
                [higherUUID],
            );
            const etag = beforeVote.headers.etag;
            assert.strictEqual(typeof etag, "string");
            const unchangedQuery = await client.get(skipSegmentsEndpoint, {
                params: { videoID },
                headers: { "If-None-Match": etag },
            });
            assert.strictEqual(unchangedQuery.status, 304);

            const vote = await client.post("/api/voteOnSponsorTime", null, {
                params: { UUID: higherUUID, userID: voteUserID, type: 0 },
            });
            assert.strictEqual(vote.status, 200);

            const afterVote = await client.get(skipSegmentsEndpoint, {
                params: { videoID },
                headers: { "If-None-Match": etag },
            });
            assert.strictEqual(afterVote.status, 200);
            assert.deepStrictEqual(
                afterVote.data.map((segment: { UUID: string }) => segment.UUID),
                [lowerUUID],
            );
        } finally {
            groupCacheStub.restore();
        }
    });

    it("hides stale-duration segments and exposes only the new submission through the query API", async () => {
        const videoID = "workflow-duration-change";
        const oldUUID = "workflow-duration-old";
        await insertSegment({ videoID, UUID: oldUUID, startTime: 1, endTime: 10, videoDuration: 100 });
        await db.prepare(
            "run",
            `INSERT INTO "lockCategories" ("userID", "videoID", "category", "actionType", "service")
            VALUES('duration-lock-owner', ?, 'sponsor', 'skip', 'YouTube')`,
            [videoID],
        );

        const beforeChange = await querySegments(videoID);
        assert.deepStrictEqual(
            beforeChange.data.map((segment: { UUID: string }) => segment.UUID),
            [oldUUID],
        );
        const etag = beforeChange.headers.etag;
        assert.strictEqual(typeof etag, "string");

        const submission = await postSkipSegmentJSON({
            videoID,
            cid: "1",
            videoDuration: 120,
            userID: submitUserID,
            segments: [{ segment: [20, 30], category: "sponsor" }],
        });
        assert.strictEqual(submission.status, 200);

        const afterChange = await client.get(skipSegmentsEndpoint, {
            params: { videoID },
            headers: { "If-None-Match": etag },
        });
        assert.strictEqual(afterChange.status, 200);
        assert.deepStrictEqual(
            afterChange.data.map((segment: { UUID: string }) => segment.UUID),
            [submission.data[0].UUID],
        );

        const oldSegment = await db.prepare("get", 'SELECT "hidden" FROM "sponsorTimes" WHERE "UUID" = ?', [oldUUID]);
        const lock = await db.prepare("get", 'SELECT "videoID" FROM "lockCategories" WHERE "videoID" = ?', [videoID]);
        assert.strictEqual(oldSegment.hidden, 1);
        assert.strictEqual(lock, undefined);
    });

    it("shows a shadow-banned submission only to the IP that submitted it", async () => {
        const videoID = "BV1wf411c7mD";
        const shadowUserID = "segment-workflow-shadow-user";
        const ownerIP = "203.0.113.10";
        const otherIP = "203.0.113.11";
        await db.prepare("run", 'INSERT INTO "shadowBannedUsers" ("userID") VALUES(?)', [getHash(shadowUserID)]);
        const modeStub = sinon.stub(config, "mode").value("production");

        try {
            const submission = await client.post(
                skipSegmentsEndpoint,
                {
                    videoID,
                    cid: "1",
                    userID: shadowUserID,
                    segments: [{ segment: [40, 50], category: "sponsor" }],
                },
                { headers: { "X-Forwarded-For": ownerIP } },
            );
            assert.strictEqual(submission.status, 200);

            const ownerQuery = await client.get(skipSegmentsEndpoint, {
                params: { videoID },
                headers: { "X-Forwarded-For": ownerIP },
            });
            const otherQuery = await client.get(skipSegmentsEndpoint, {
                params: { videoID },
                headers: { "X-Forwarded-For": otherIP },
            });

            assert.deepStrictEqual(
                ownerQuery.data.map((segment: { UUID: string }) => segment.UUID),
                [submission.data[0].UUID],
            );
            assert.deepStrictEqual(otherQuery.data, []);
        } finally {
            modeStub.restore();
        }
    });

    it("invalidates cached queries and ETags when a VIP purges all segments", async () => {
        const videoID = "workflow-purge-query-cache";
        const UUID = "workflow-purge-query-uuid";
        await insertSegment({ videoID, UUID, startTime: 60, endTime: 70 });

        const beforePurge = await querySegments(videoID);
        const etag = beforePurge.headers.etag;
        assert.strictEqual(typeof etag, "string");
        assert.deepStrictEqual(
            beforePurge.data.map((segment: { UUID: string }) => segment.UUID),
            [UUID],
        );

        const purge = await client.post("/api/purgeAllSegments", { videoID, userID: voteUserID });
        assert.strictEqual(purge.status, 200);

        const afterPurge = await client.get(skipSegmentsEndpoint, {
            params: { videoID },
            headers: { "If-None-Match": etag },
        });
        assert.strictEqual(afterPurge.status, 200);
        assert.deepStrictEqual(afterPurge.data, []);
    });
});
