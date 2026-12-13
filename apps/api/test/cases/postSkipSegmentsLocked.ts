import assert from "assert";
import { postSkipSegmentJSON } from "../utils/postSkipSegments";
import { getHash } from "../../src/utils/HashCacheUtil";
import { db } from "../../src/databases/databases";

describe("postSkipSegments - LockedVideos", () => {
    const userIDOne = "postSkip-DurationUserOne";
    const VIPLockUser = "VIPUser-lockCategories";
    const submittingVIP = "VIPUser-locked-submission";
    const videoID = "lockedVideo";
    const userID = userIDOne;

    before(async () => {
        const insertLockCategoriesQuery = `INSERT INTO "lockCategories" ("userID", "videoID", "category", "reason") VALUES(?, ?, ?, ?)`;
        await db.prepare("run", insertLockCategoriesQuery, [getHash(VIPLockUser), videoID, "sponsor", "Custom Reason"]);
        await db.prepare("run", insertLockCategoriesQuery, [getHash(VIPLockUser), videoID, "intro", ""]);
        await db.prepare("run", 'INSERT INTO "vipUsers" ("userID") VALUES (?)', [getHash(submittingVIP)]);
    });

    it("Should return 403 and custom reason for submiting in lockedCategory", (done) => {
        postSkipSegmentJSON({
            userID,
            videoID,
            segments: [
                {
                    segment: [1, 10],
                    category: "sponsor",
                },
            ],
        })
            .then((res) => {
                assert.strictEqual(res.status, 403);
                assert.match(res.data, /sponsor 分类已锁定/);
                assert.match(res.data, /Custom Reason/);
                done();
            })
            .catch((err) => done(err));
    });

    it("Should return not be 403 when submitting with locked category but unlocked actionType", (done) => {
        postSkipSegmentJSON({
            userID,
            videoID,
            segments: [
                {
                    segment: [1, 10],
                    category: "sponsor",
                    actionType: "mute",
                },
            ],
        })
            .then((res) => {
                assert.strictEqual(res.status, 200);
                done();
            })
            .catch((err) => done(err));
    });

    it("Should return 403 for submiting in lockedCategory", (done) => {
        postSkipSegmentJSON({
            userID,
            videoID,
            segments: [
                {
                    segment: [1, 10],
                    category: "intro",
                },
            ],
        })
            .then((res) => {
                assert.strictEqual(res.status, 403);
                assert.doesNotMatch(res.data, /锁定原因/);
                assert.doesNotMatch(res.data, /Custom Reason/);
                done();
            })
            .catch((err) => done(err));
    });

    it("allows a VIP to submit to a locked category", async () => {
        const response = await postSkipSegmentJSON({
            userID: submittingVIP,
            videoID,
            segments: [
                {
                    segment: [20, 30],
                    category: "sponsor",
                },
            ],
        });
        const row = await db.prepare(
            "get",
            'SELECT "category", "actionType", "locked" FROM "sponsorTimes" WHERE "videoID" = ? AND "startTime" = 20',
            [videoID],
        );

        assert.strictEqual(response.status, 200);
        assert.deepStrictEqual(row, { category: "sponsor", actionType: "skip", locked: 0 });
    });

    it("allows a first-time contributor on another page of a locked video", async () => {
        const videoID = "multi-page-video";
        const owner = getHash("page-lock-owner");
        await db.prepare("run", `INSERT INTO "lockCategories" ("userID", "videoID", cid, category) VALUES (?, ?, '1', 'sponsor')`, [
            owner,
            videoID,
        ]);
        try {
            const submission = { videoID, userID: "new-page-contributor", segments: [{ segment: [31, 40], category: "sponsor" }] };
            assert.strictEqual((await postSkipSegmentJSON({ ...submission, cid: "1" })).status, 403);
            assert.strictEqual((await postSkipSegmentJSON({ ...submission, cid: "2" })).status, 200);
        } finally {
            await db.prepare("run", `DELETE FROM "lockCategories" WHERE "userID" = ? AND "videoID" = ?`, [owner, videoID]);
        }
    });
});
