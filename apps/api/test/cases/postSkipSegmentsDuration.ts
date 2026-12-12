import assert from "assert";
import { postSkipSegmentJSON, postSkipSegmentParam, convertSingleToDBFormat } from "../utils/postSkipSegments";
import { getHash } from "../../src/utils/HashCacheUtil";
import { partialDeepEquals } from "../utils/partialDeepEquals";
import { db } from "../../src/databases/databases";

describe("postSkipSegments - duration", () => {
    const userIDOne = "postSkip-DurationUserOne";
    const userIDTwo = "postSkip-DurationUserTwo";
    const videoID = "postSkip-DurationVideo";
    const userID = userIDOne;

    const queryDatabaseDuration = (videoID: string) =>
        db.prepare("get", `SELECT "startTime", "endTime", "locked", "category", "videoDuration" FROM "sponsorTimes" WHERE "videoID" = ?`, [
            videoID,
        ]);

    before(async () => {
        const insertSponsorTimeQuery =
            'INSERT INTO "sponsorTimes" ("videoID", "cid", "startTime", "endTime", "votes", "UUID", "userID", "timeSubmitted", views, category, "actionType", "service", "videoDuration", "shadowHidden", "hashedVideoID") VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
        await db.prepare("run", insertSponsorTimeQuery, [
            "full_video_duration_segment",
            "1",
            0,
            0,
            0,
            "full-video-duration-uuid-0",
            userIDTwo,
            0,
            0,
            "sponsor",
            "full",
            "YouTube",
            123,
            0,
            "full_video_duration_segment",
        ]);
        await db.prepare("run", insertSponsorTimeQuery, [
            "full_video_duration_segment",
            "1",
            25,
            30,
            0,
            "full-video-duration-uuid-1",
            userIDTwo,
            0,
            0,
            "sponsor",
            "skip",
            "YouTube",
            123,
            0,
            "full_video_duration_segment",
        ]);
    });

    it("Should be able to submit a single time with a precise duration close to the one from the YouTube API (JSON method)", (done) => {
        const segment = {
            segment: [1, 10],
            category: "sponsor",
        };
        postSkipSegmentJSON({
            userID,
            videoID,
            videoDuration: 4980.2,
            segments: [segment],
        })
            .then(async (res) => {
                assert.strictEqual(res.status, 200);
                const row = await queryDatabaseDuration(videoID);
                const expected = {
                    ...convertSingleToDBFormat(segment),
                    locked: 0,
                    videoDuration: 4980.2,
                };
                assert.ok(partialDeepEquals(row, expected));
                done();
            })
            .catch((err) => done(err));
    });

    it("Should be able to submit a single time with a duration in the body (JSON method)", (done) => {
        const videoID = "noDuration";
        const segment = {
            segment: [0, 10],
            category: "sponsor",
        };
        postSkipSegmentJSON({
            userID,
            videoID,
            videoDuration: 100,
            segments: [segment],
        })
            .then(async (res) => {
                assert.strictEqual(res.status, 200);
                const row = await queryDatabaseDuration(videoID);
                const expected = {
                    ...convertSingleToDBFormat(segment),
                    locked: 0,
                    videoDuration: 100,
                };
                assert.ok(partialDeepEquals(row, expected));
                done();
            })
            .catch((err) => done(err));
    });

    it("Should be able to submit with a new duration, and hide old submissions and remove segment locks", async () => {
        const videoID = "noDuration";
        const segment = {
            segment: [1, 10],
            category: "sponsor",
        };
        await db.prepare(
            "run",
            `INSERT INTO "lockCategories" ("userID", "videoID", "category")
            VALUES(?, ?, ?)`,
            [getHash("generic-VIP"), videoID, "sponsor"],
        );
        try {
            const res = await postSkipSegmentJSON({
                userID,
                videoID,
                videoDuration: 100,
                segments: [segment],
            });
            assert.strictEqual(res.status, 200);
            const lockCategoriesRow = await db.prepare("get", `SELECT * from "lockCategories" WHERE videoID = ?`, [videoID]);
            const videoRows = await db.prepare(
                "all",
                `SELECT "startTime", "endTime", "locked", "category", "videoDuration"
                FROM "sponsorTimes" WHERE "videoID" = ? AND hidden = 0`,
                [videoID],
            );
            const hiddenVideoRows = await db.prepare(
                "all",
                `SELECT "startTime", "endTime", "locked", "category", "videoDuration"
                FROM "sponsorTimes" WHERE "videoID" = ? AND hidden = 1`,
                [videoID],
            );
            assert.ok(!lockCategoriesRow);
            const expected = {
                ...convertSingleToDBFormat(segment),
                locked: 0,
                videoDuration: 100,
            };
            assert.ok(partialDeepEquals(videoRows[0], expected));
            assert.strictEqual(videoRows.length, 1);
            assert.strictEqual(hiddenVideoRows.length, 1);
        } catch (e) {
            return e;
        }
    });

    it("Should return 400 when the segment exceeds the client duration and the API duration is 0", (done) => {
        postSkipSegmentJSON({
            userID,
            videoID: "noDurationBoundary",
            videoDuration: 100,
            segments: [
                {
                    segment: [30, 10000],
                    category: "sponsor",
                },
            ],
        })
            .then((res) => {
                assert.strictEqual(res.status, 400);
                done();
            })
            .catch((err) => done(err));
    });

    it("Should be able to submit with a new duration, and not hide full video segments", async () => {
        const videoID = "full_video_duration_segment";
        const segment = {
            segment: [20, 30],
            category: "sponsor",
        };
        const res = await postSkipSegmentJSON({
            userID,
            videoID,
            videoDuration: 100,
            segments: [segment],
        });
        assert.strictEqual(res.status, 200);
        const videoRows = await db.prepare(
            "all",
            `SELECT "startTime", "endTime", "locked", "category", "actionType", "videoDuration"
            FROM "sponsorTimes" WHERE "videoID" = ? AND hidden = 0`,
            [videoID],
        );
        const hiddenVideoRows = await db.prepare(
            "all",
            `SELECT "startTime", "endTime", "locked", "category", "videoDuration"
            FROM "sponsorTimes" WHERE "videoID" = ? AND hidden = 1`,
            [videoID],
        );
        assert.strictEqual(videoRows.length, 2);
        const expected = {
            ...convertSingleToDBFormat(segment),
            locked: 0,
            videoDuration: 100,
        };
        const fullExpected = {
            category: "sponsor",
            actionType: "full",
        };
        assert.ok(
            (partialDeepEquals(videoRows[0], fullExpected) && partialDeepEquals(videoRows[1], expected)) ||
                (partialDeepEquals(videoRows[1], fullExpected) && partialDeepEquals(videoRows[0], expected)),
        );
        assert.strictEqual(hiddenVideoRows.length, 1);
    });

    it("Should be able to submit a single time with a duration from the YouTube API (JSON method)", (done) => {
        const segment = {
            segment: [0, 10],
            category: "sponsor",
        };
        const videoID = "postDuration-ytjson";
        postSkipSegmentJSON({
            userID,
            videoID,
            videoDuration: 100,
            segments: [segment],
        })
            .then(async (res) => {
                assert.strictEqual(res.status, 200);
                const row = await queryDatabaseDuration(videoID);
                const expected = {
                    ...convertSingleToDBFormat(segment),
                    videoDuration: 4980,
                };
                assert.ok(partialDeepEquals(row, expected));
                done();
            })
            .catch((err) => done(err));
    });

    it("Should successfully submit if video is private", (done) => {
        const videoID = "private-video";
        postSkipSegmentParam({
            videoID,
            startTime: 1,
            endTime: 5,
            category: "sponsor",
            userID,
        })
            .then((res) => {
                assert.strictEqual(res.status, 200);
                done();
            })
            .catch((err) => done(err));
    });

    it("does not hide old segments when only the client claims the duration changed", async () => {
        const videoID = "unverified-duration-change";
        await db.prepare(
            "run",
            `INSERT INTO "sponsorTimes" ("videoID", "cid", "startTime", "endTime", "votes", "UUID", "userID", "timeSubmitted", "views", "category", "actionType", "service", "videoDuration", "shadowHidden", "hashedVideoID")
            VALUES(?, '1', 1, 10, 0, 'unverified-duration-old', ?, 1, 0, 'sponsor', 'skip', 'YouTube', 100, 0, ?)`,
            [videoID, userIDTwo, getHash(videoID, 1)],
        );

        const response = await postSkipSegmentJSON({
            videoID,
            cid: "1",
            userID,
            videoDuration: 200,
            segments: [{ segment: [20, 30], category: "sponsor" }],
        });
        const oldSegment = await db.prepare("get", `SELECT "hidden" FROM "sponsorTimes" WHERE "UUID" = 'unverified-duration-old'`);

        assert.strictEqual(response.status, 200);
        assert.strictEqual(oldSegment.hidden, 0);
    });

    it("applies an official duration change even when the new submission is rejected", async () => {
        const videoID = "duration-change-invalid-submission";
        await db.prepare(
            "run",
            `INSERT INTO "sponsorTimes" ("videoID", "cid", "startTime", "endTime", "votes", "UUID", "userID", "timeSubmitted", "views", "category", "actionType", "service", "videoDuration", "shadowHidden", "hashedVideoID")
            VALUES(?, '1', 1, 10, 0, 'duration-change-invalid-old', ?, 1, 0, 'sponsor', 'skip', 'YouTube', 100, 0, ?)`,
            [videoID, userIDTwo, getHash(videoID, 1)],
        );
        await db.prepare(
            "run",
            `INSERT INTO "lockCategories" ("userID", "videoID", "category", "actionType", "service")
            VALUES(?, ?, 'sponsor', 'skip', 'YouTube')`,
            [getHash("generic-VIP"), videoID],
        );

        const response = await postSkipSegmentJSON({
            videoID,
            cid: "1",
            userID,
            videoDuration: 120,
            segments: [{ segment: [20, 121], category: "sponsor" }],
        });
        const oldSegment = await db.prepare("get", `SELECT "hidden" FROM "sponsorTimes" WHERE "UUID" = 'duration-change-invalid-old'`);
        const lock = await db.prepare("get", `SELECT "videoID" FROM "lockCategories" WHERE "videoID" = ?`, [videoID]);

        assert.strictEqual(response.status, 400);
        assert.strictEqual(oldSegment.hidden, 1);
        assert.strictEqual(lock, undefined);
    });
});
