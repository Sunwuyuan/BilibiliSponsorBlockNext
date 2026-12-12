import assert from "assert";
import sinon from "sinon";
import { db } from "../../src/databases/databases";
import * as CategoryLocks from "../../src/service/segment/lockCategories";
import { hideStaleSegmentsAfterVote } from "../../src/service/segment/videoDuration";
import { submitSegments } from "../../src/service/segment/segmentSubmission";
import { SubmissionInput } from "../../src/service/segment/submitSegmentInput";
import { getSegmentsByHash } from "../../src/service/segment/segmentCache";
import { SegmentUUID } from "../../src/types/segments.model";
import { client } from "../utils/httpClient";
import { videoID, userID, ip, prefix, service, insert, details, useMultiPartFixture } from "../utils/multiPartSegments";

describe("multiPartSubmission", () => {
    const { videoDetails } = useMultiPartFixture();

    it("does not hide either page when their different official durations have not changed", async () => {
        await insert("multipart-p1", "1", 100, 1);
        await insert("multipart-p2", "2", 200, 2);
        await hideStaleSegmentsAfterVote("multipart-p1" as SegmentUUID);
        const rows = await db.prepare("all", `SELECT "hidden" FROM "sponsorTimes" WHERE "videoID" = ?`, [videoID]);
        assert.deepStrictEqual(rows, [{ hidden: 0 }, { hidden: 0 }]);
    });

    it("hides stale segments only on the page whose duration changed", async () => {
        await insert("multipart-p1", "1", 90, 2);
        await insert("multipart-p2", "2", 200, 1);
        await hideStaleSegmentsAfterVote("multipart-p1" as SegmentUUID);
        const rows = await db.prepare("all", `SELECT "cid", "hidden" FROM "sponsorTimes" WHERE "videoID" = ? ORDER BY "cid"`, [videoID]);
        assert.deepStrictEqual(rows, [
            { cid: "1", hidden: 1 },
            { cid: "2", hidden: 0 },
        ]);
    });

    it("checks submission coverage against the current page only", async () => {
        videoDetails()
            .withArgs(videoID)
            .resolves(details([1000, 100]));
        await insert("multipart-coverage", "1", 1000, 1);
        await db.prepare("run", `UPDATE "sponsorTimes" SET "startTime" = 0, "endTime" = 500 WHERE "UUID" = 'multipart-coverage'`);
        const result = await submitSegments(
            {
                videoID,
                cid: "2",
                userID,
                service,
                videoDuration: 100,
                userAgent: "test",
                segments: [{ segment: ["10", "20"], category: "sponsor", actionType: "skip", description: "" }],
            } as SubmissionInput,
            ip,
        );
        assert.strictEqual(result.status, 200);
        assert.strictEqual((result.json as unknown[]).length, 1);
    });

    for (const cid of [0, -1, ["1"], {}, true, "", "01"]) {
        it(`rejects malformed submission cid ${JSON.stringify(cid)}`, async () => {
            const response = await client.post("/api/skipSegments", {
                videoID,
                cid,
                userID,
                videoDuration: 100,
                segments: [{ segment: [10, 20], category: "sponsor" }],
            });
            assert.strictEqual(response.status, 400);
        });
    }

    it("normalizes a numeric cid before storing and querying segments", async () => {
        const response = await client.post("/api/skipSegments", {
            videoID,
            cid: 2,
            userID,
            videoDuration: 200,
            segments: [{ segment: [10, 20], category: "sponsor" }],
        });
        assert.strictEqual(response.status, 200);
        const row = await db.prepare("get", `SELECT "cid" FROM "sponsorTimes" WHERE "videoID" = ?`, [videoID]);
        assert.strictEqual(row.cid, "2");
    });

    it("invalidates hidden segments even when clearing category locks fails", async () => {
        await insert("multipart-lock-failure", "1", 90, 1);
        await getSegmentsByHash(prefix, service);
        const failure = sinon.stub(CategoryLocks, "removeCategoryLocks").rejects(new Error("lock deletion failed"));
        try {
            await assert.rejects(hideStaleSegmentsAfterVote("multipart-lock-failure" as SegmentUUID), /lock deletion failed/);
        } finally {
            failure.restore();
        }
        const segments = await getSegmentsByHash(prefix, service);
        assert.strictEqual(segments[0].hidden, 1);
    });
});
