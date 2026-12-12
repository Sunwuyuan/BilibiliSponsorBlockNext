import assert from "assert";
import sinon from "sinon";
import { db } from "../../src/databases/databases";
import { refreshCid } from "../../src/cronjob/refreshCid";
import { getHash } from "../../src/utils/HashCacheUtil";
import { videoID, insert, details, useMultiPartFixture } from "../utils/multiPartSegments";

describe("multiPartCidRepair", () => {
    const { videoDetails } = useMultiPartFixture();

    it("backfills a unique duration match instead of assuming the first page", async () => {
        await insert("multipart-legacy-empty", "", 200, 1);
        await refreshCid();
        const rows = await db.prepare("all", `SELECT "cid", "hidden" FROM "sponsorTimes" WHERE "videoID" = ?`, [videoID]);
        assert.deepStrictEqual(rows, [{ cid: "2", hidden: 0 }]);
    });

    it("leaves ambiguous legacy page matches unassigned", async () => {
        videoDetails()
            .withArgs(videoID)
            .resolves(details([100, 100]));
        await insert("multipart-ambiguous", "", 100, 1);
        await refreshCid();
        const row = await db.prepare("get", `SELECT "cid", "hidden" FROM "sponsorTimes" WHERE "UUID" = 'multipart-ambiguous'`);
        assert.deepStrictEqual(row, { cid: "", hidden: 0 });
    });

    it("allows the cid repair job to run again after a database failure", async () => {
        const failure = sinon.stub(db, "prepare").rejects(new Error("cid lookup failed"));
        try {
            await assert.rejects(refreshCid(), /cid lookup failed/);
        } finally {
            failure.restore();
        }
        await insert("multipart-retry", "", 200, 1);
        await refreshCid();
        const row = await db.prepare("get", `SELECT "cid" FROM "sponsorTimes" WHERE "UUID" = 'multipart-retry'`);
        assert.strictEqual(row.cid, "2");
    });

    it("keeps full-video labels and unknown durations visible during legacy cid repair", async () => {
        videoDetails()
            .withArgs(videoID)
            .resolves(details([100]));
        await insert("multipart-legacy-full", "", 90, 1);
        await insert("multipart-legacy-unknown", "", 0, 2);
        await db.prepare("run", `UPDATE "sponsorTimes" SET "actionType" = 'full' WHERE "UUID" = 'multipart-legacy-full'`);
        await refreshCid();
        const rows = await db.prepare("all", `SELECT "cid", "hidden" FROM "sponsorTimes" WHERE "videoID" = ?`, [videoID]);
        assert.deepStrictEqual(rows, [
            { cid: "1", hidden: 0 },
            { cid: "1", hidden: 0 },
        ]);
    });

    it("backfills a port binding using its unique matching page", async () => {
        await db.prepare(
            "run",
            `INSERT INTO "portVideo" ("UUID", "bvID", "cid", "ytbID", "userID", "timeSubmitted", "biliDuration", "ytbDuration", "hidden", "votes", "locked", "hashedBvID") VALUES('multipart-port-legacy', ?, '', 'ytb', 'user', 1, 200, 200, 0, 0, 0, ?)`,
            [videoID, getHash(videoID, 1)],
        );
        await refreshCid();
        const row = await db.prepare("get", `SELECT "cid", "hidden" FROM "portVideo" WHERE "UUID" = 'multipart-port-legacy'`);
        assert.deepStrictEqual(row, { cid: "2", hidden: 0 });
    });
});
