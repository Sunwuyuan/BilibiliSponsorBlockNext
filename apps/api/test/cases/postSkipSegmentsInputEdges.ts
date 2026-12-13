import assert from "assert";
import { acquireLock } from "../../src/service/redis/redisLock";
import { postSkipSegmentJSON } from "../utils/postSkipSegments";
import sinon from "sinon";
import { db, privateDB } from "../../src/databases/databases";
import { client } from "../utils/httpClient";
import { config } from "../../src/config";
import { postSkipSegmentParam } from "../utils/postSkipSegments";
import { ImportMock } from "ts-mock-imports";
import * as LockCategoryRepository from "../../src/dao/lockCategoryRepository";
import * as SubmissionRepository from "../../src/dao/submissionRepository";

describe("postSkipSegments input and concurrency edges", () => {
    const userID = "post-skip-input-edge-user";
    const segments = [
        {
            segment: [1, 10],
            category: "sponsor",
        },
    ];

    it("rejects a submission without a userID before processing segments", async () => {
        const response = await postSkipSegmentJSON({
            videoID: "missing-user-video",
            cid: "1",
            segments,
        });

        assert.strictEqual(response.status, 400);
        assert.strictEqual(response.data, "No userID provided");
    });

    for (const [name, malformedSegments] of [
        ["non-array value", {}],
        ["null value", null],
        ["null entry", [null]],
        ["missing time pair", [{ category: "sponsor" }]],
        ["one-element time pair", [{ segment: [1], category: "sponsor" }]],
        ["three-element time pair", [{ segment: [1, 2, 3], category: "sponsor" }]],
        ["missing category", [{ segment: [1, 2] }]],
    ] as const) {
        it(`rejects segments with a ${name}`, async () => {
            const response = await postSkipSegmentJSON({
                videoID: `malformed-segments-${name.replaceAll(" ", "-")}`,
                cid: "1",
                userID,
                segments: malformedSegments,
            });

            assert.strictEqual(response.status, 400);
            assert.strictEqual(response.data, "No valid segments.");
        });
    }

    it("rejects a video that cannot be resolved when cid is omitted", async () => {
        const response = await postSkipSegmentJSON({
            videoID: "knownWrongID",
            userID,
            segments,
        });

        assert.strictEqual(response.status, 400);
        assert.strictEqual(response.data, "视频不存在");
    });

    it("rejects a video that cannot be resolved when cid is provided", async () => {
        const response = await postSkipSegmentJSON({
            videoID: "knownWrongID",
            cid: "1",
            userID,
            segments,
        });

        assert.strictEqual(response.status, 400);
        assert.strictEqual(response.data, "cid有误！请刷新页面再试");
    });

    it("rejects a multi-page video when cid is omitted", async () => {
        const response = await postSkipSegmentJSON({
            videoID: "multi-page-video",
            userID,
            segments,
        });

        assert.strictEqual(response.status, 400);
        assert.strictEqual(response.data, "暂不支持分P视频提交");
    });

    it("rejects a malformed cid", async () => {
        const response = await postSkipSegmentJSON({
            videoID: "malformed-cid-video",
            cid: "not-a-cid",
            userID,
            segments,
        });

        assert.strictEqual(response.status, 400);
        assert.match(response.data, /No valid cid/);
    });

    it("rejects a cid that is valid in format but absent from video details", async () => {
        const response = await postSkipSegmentJSON({
            videoID: "unknown-page-video",
            cid: "2",
            userID,
            segments,
        });

        assert.strictEqual(response.status, 400);
        assert.strictEqual(response.data, "cid有误！请刷新页面再试");
    });

    for (const cid of ["0", "01", "1.5", "1e2"]) {
        it(`rejects cid ${cid} at the positive-integer format boundary`, async () => {
            const response = await postSkipSegmentJSON({
                videoID: `invalid-cid-${cid}`,
                cid,
                userID,
                segments,
            });

            assert.strictEqual(response.status, 400);
            assert.match(response.data, /cid有误/);
        });
    }

    it("accepts a sponsor segment exactly one second long", async () => {
        const videoID = "submit-one-second-boundary";
        const response = await postSkipSegmentJSON({
            videoID,
            cid: "1",
            userID,
            segments: [{ segment: [10, 11], category: "sponsor" }],
        });
        const row = await db.prepare("get", 'SELECT "startTime", "endTime" FROM "sponsorTimes" WHERE "videoID" = ?', [videoID]);

        assert.strictEqual(response.status, 200);
        assert.deepStrictEqual(row, { startTime: 10, endTime: 11 });
    });

    it("accepts a segment ending exactly at the known video duration", async () => {
        const videoID = "submit-exact-video-duration";
        const response = await postSkipSegmentJSON({
            videoID,
            cid: "1",
            userID,
            segments: [{ segment: [4970, 4980], category: "sponsor" }],
        });

        assert.strictEqual(response.status, 200);
    });

    it("rejects a segment ending beyond the known video duration", async () => {
        const videoID = "submit-beyond-video-duration";
        const response = await postSkipSegmentJSON({
            videoID,
            cid: "1",
            userID,
            segments: [{ segment: [4970, 4980.001], category: "sponsor" }],
        });
        const row = await db.prepare("get", 'SELECT "UUID" FROM "sponsorTimes" WHERE "videoID" = ?', [videoID]);

        assert.strictEqual(response.status, 400);
        assert.strictEqual(row, undefined);
    });

    it("rejects a POI beyond the known video duration", async () => {
        const videoID = "submit-poi-beyond-video-duration";
        const response = await postSkipSegmentJSON({
            videoID,
            cid: "1",
            userID,
            segments: [{ segment: [4980.001, 4980.001], category: "poi_highlight", actionType: "poi" }],
        });

        assert.strictEqual(response.status, 400);
    });

    it("allows a segment when neither the API nor the client knows the video duration", async () => {
        const videoID = "submit-unknown-video-duration";
        const response = await postSkipSegmentJSON({
            videoID,
            cid: "1",
            userID,
            segments: [{ segment: [10, 20], category: "sponsor" }],
        });
        const row = await db.prepare("get", 'SELECT "videoDuration" FROM "sponsorTimes" WHERE "videoID" = ?', [videoID]);

        assert.strictEqual(response.status, 200);
        assert.strictEqual(row.videoDuration, 0);
    });

    it("accepts a POI exactly at the minimum start time", async () => {
        const videoID = "submit-poi-minimum-boundary";
        const response = await postSkipSegmentJSON({
            videoID,
            cid: "1",
            userID,
            segments: [
                {
                    segment: [config.poiMinimumStartTime, config.poiMinimumStartTime],
                    category: "poi_highlight",
                    actionType: "poi",
                },
            ],
        });

        assert.strictEqual(response.status, 200);
    });

    it("enforces the private user ID length immediately below and at the boundary", async () => {
        const minimumLength = 5;
        const minLengthStub = sinon.stub(config, "minUserIDLength").value(minimumLength);

        try {
            const rejected = await postSkipSegmentJSON({
                videoID: "submit-user-id-below-boundary",
                cid: "1",
                userID: "u".repeat(minimumLength - 1),
                segments,
            });
            const acceptedVideoID = "submit-user-id-at-boundary";
            const accepted = await postSkipSegmentJSON({
                videoID: acceptedVideoID,
                cid: "1",
                userID: "u".repeat(minimumLength),
                segments,
            });
            const row = await db.prepare("get", 'SELECT count(*) AS "count" FROM "sponsorTimes" WHERE "videoID" = ?', [acceptedVideoID]);

            assert.strictEqual(rejected.status, 400);
            assert.strictEqual(accepted.status, 200);
            assert.strictEqual(row.count, 1);
        } finally {
            minLengthStub.restore();
        }
    });

    for (const [name, startTime, endTime] of [
        ["negative start", -1, 10],
        ["end before start", 10, 9],
        ["NaN start", "NaN", 10],
        ["infinite end", 10, "Infinity"],
        ["partially numeric start", "1abc", 10],
        ["comma decimal end", 1, "2,5"],
    ] as const) {
        it(`rejects a segment with ${name}`, async () => {
            const response = await postSkipSegmentParam({
                videoID: `submit-invalid-time-${name.replaceAll(" ", "-")}`,
                cid: "1",
                userID,
                category: "sponsor",
                startTime,
                endTime,
            });

            assert.strictEqual(response.status, 400);
        });
    }

    it("rejects an explicitly unknown actionType instead of defaulting it to skip", async () => {
        const response = await postSkipSegmentJSON({
            videoID: "submit-unknown-action-type",
            cid: "1",
            userID,
            segments: [{ segment: [1, 10], category: "sponsor", actionType: "unknown-action" }],
        });

        assert.strictEqual(response.status, 400);
    });

    it("rejects poi_highlight with the retired skip compatibility action", async () => {
        const response = await postSkipSegmentJSON({
            videoID: "submit-poi-retired-skip-action",
            cid: "1",
            userID,
            segments: [{ segment: [10, 10], category: "poi_highlight", actionType: "skip" }],
        });

        assert.strictEqual(response.status, 400);
    });

    for (const videoDuration of ["100seconds", "Infinity", -1]) {
        it(`rejects invalid videoDuration ${videoDuration}`, async () => {
            const response = await postSkipSegmentJSON({
                videoID: `submit-invalid-duration-${videoDuration}`,
                cid: "1",
                userID,
                videoDuration,
                segments,
            });

            assert.strictEqual(response.status, 400);
        });
    }

    it("does not partially persist a multi-segment request containing an invalid segment", async () => {
        const videoID = "submit-mixed-validity-atomicity";
        const response = await postSkipSegmentJSON({
            videoID,
            cid: "1",
            userID,
            segments: [
                { segment: [1, 10], category: "sponsor" },
                { segment: [-1, 5], category: "intro" },
            ],
        });
        const row = await db.prepare("get", 'SELECT count(*) AS "count" FROM "sponsorTimes" WHERE "videoID" = ?', [videoID]);

        assert.strictEqual(response.status, 400);
        assert.strictEqual(row.count, 0);
    });

    it("returns 429 while another submission for the same video and cid is locked", async () => {
        const videoID = "concurrent-submit-video";
        const lock = await acquireLock(`postSkipSegment:${videoID}.1`);
        assert.strictEqual(lock.status, true);

        try {
            const response = await postSkipSegmentJSON({
                videoID,
                cid: "1",
                userID,
                segments,
            });

            assert.strictEqual(response.status, 429);
            assert.strictEqual(response.data, "已有进行中的提交！");
        } finally {
            if (lock.status) lock.unlock();
        }
    });

    it("returns 500 when the public segment insert fails", async () => {
        const prepareStub = sinon.stub(SubmissionRepository, "insertSubmittedSegment").rejects(new Error("public database unavailable"));

        try {
            const response = await client.post(
                "/api/skipSegments",
                {
                    videoID: "submit-insert-failure",
                    cid: "1",
                    userID,
                    segments,
                },
                { validateStatus: () => true },
            );
            assert.strictEqual(response.status, 500);
        } finally {
            prepareStub.restore();
        }
    });

    it("releases the submission lock after an internal pre-insert failure", async () => {
        const videoID = "submit-pre-insert-failure-retry";
        const originalFind = LockCategoryRepository.findCategoryLocks;
        const findStub = ImportMock.mockFunction(LockCategoryRepository, "findCategoryLocks");
        findStub.callsFake((requestedVideoID, service, cid) => {
            if (requestedVideoID === videoID) throw new Error("lock category database unavailable");
            return originalFind(requestedVideoID, service, cid);
        });

        let failedStatus: number;
        try {
            failedStatus = (await client.post("/api/skipSegments", { videoID, cid: "1", userID, segments }, { validateStatus: () => true }))
                .status;
        } finally {
            findStub.restore();
        }

        const retried = await postSkipSegmentJSON({ videoID, cid: "1", userID, segments });
        assert.strictEqual(failedStatus, 500);
        assert.strictEqual(retried.status, 200);
    });

    it("releases the submission lock when the warning lookup fails", async () => {
        const videoID = "submit-warning-lookup-failure-retry";
        const findStub = ImportMock.mockFunction(SubmissionRepository, "findActiveSubmissionWarnings");
        findStub.rejects(new Error("warning database unavailable"));

        let failedStatus: number;
        try {
            failedStatus = (await client.post("/api/skipSegments", { videoID, cid: "1", userID, segments }, { validateStatus: () => true }))
                .status;
        } finally {
            findStub.restore();
        }

        const retried = await postSkipSegmentJSON({ videoID, cid: "1", userID, segments });
        assert.strictEqual(failedStatus, 500);
        assert.strictEqual(retried.status, 200);
    });

    it("serializes identical submissions from different users", async () => {
        const videoID = "concurrent-different-users-same-segment";
        const originalFind = SubmissionRepository.findActiveSubmissionWarnings;
        let releaseFirstLookup!: () => void;
        let markFirstLookupStarted!: () => void;
        const firstLookupGate = new Promise<void>((resolve) => {
            releaseFirstLookup = resolve;
        });
        const firstLookupStarted = new Promise<void>((resolve) => {
            markFirstLookupStarted = resolve;
        });
        let heldFirstLookup = false;
        const findStub = ImportMock.mockFunction(SubmissionRepository, "findActiveSubmissionWarnings");
        findStub.callsFake(async (requestedUserID, issuedAfter) => {
            if (!heldFirstLookup) {
                heldFirstLookup = true;
                markFirstLookupStarted();
                await firstLookupGate;
            }
            return originalFind(requestedUserID, issuedAfter);
        });

        let responses;
        try {
            const firstResponse = postSkipSegmentJSON({ videoID, cid: "1", userID: "concurrent-submit-user-one", segments });
            await firstLookupStarted;
            const secondResponse = await postSkipSegmentJSON({ videoID, cid: "1", userID: "concurrent-submit-user-two", segments });
            releaseFirstLookup();
            responses = [await firstResponse, secondResponse];
        } finally {
            releaseFirstLookup();
            findStub.restore();
        }
        const publicCount = await db.prepare("get", 'SELECT count(*) AS "count" FROM "sponsorTimes" WHERE "videoID" = ?', [videoID]);
        const privateCount = await privateDB.prepare("get", 'SELECT count(*) AS "count" FROM "sponsorTimes" WHERE "videoID" = ?', [
            videoID,
        ]);

        assert.deepStrictEqual(responses.map((response) => response.status).sort(), [200, 429]);
        assert.strictEqual(publicCount.count, 1);
        assert.strictEqual(privateCount.count, 1);
    });

    it("allows submissions to different cids to proceed independently", async () => {
        const videoID = "concurrent-multi-page-video";
        const responses = await Promise.all([
            postSkipSegmentJSON({ videoID, cid: "1", userID: "concurrent-cid-user-one", segments }),
            postSkipSegmentJSON({
                videoID,
                cid: "2",
                userID: "concurrent-cid-user-two",
                segments: [{ segment: [20, 30], category: "intro" }],
            }),
        ]);

        assert.deepStrictEqual(
            responses.map((response) => response.status),
            [200, 200],
        );
    });

    it("releases the submission lock after a private database insert failure", async () => {
        const videoID = "submit-private-insert-failure-retry";
        const prepareStub = sinon.stub(SubmissionRepository, "insertPrivateSubmission").rejects(new Error("private database unavailable"));

        let failedStatus: number;
        try {
            failedStatus = (await client.post("/api/skipSegments", { videoID, cid: "1", userID, segments }, { validateStatus: () => true }))
                .status;
        } finally {
            prepareStub.restore();
        }
        await db.prepare("run", 'DELETE FROM "sponsorTimes" WHERE "videoID" = ?', [videoID]);

        const retried = await postSkipSegmentJSON({ videoID, cid: "1", userID, segments });
        assert.strictEqual(failedStatus, 500);
        assert.strictEqual(retried.status, 200);
    });
});
