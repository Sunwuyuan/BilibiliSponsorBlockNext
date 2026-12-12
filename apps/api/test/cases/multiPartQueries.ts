import assert from "assert";
import { db, privateDB } from "../../src/databases/databases";
import { querySegmentsByHash } from "../../src/service/segment/segmentQuery";
import { queryVideoLabelsByVideoID, queryVideoLabelsByHash } from "../../src/service/segment/videoLabels";
import { getHash } from "../../src/utils/HashCacheUtil";
import { config } from "../../src/config";
import { ActionType, Category } from "../../src/types/segments.model";
import { videoID, ip, prefix, service, insert, useMultiPartFixture } from "../utils/multiPartSegments";

describe("multiPartQueries", () => {
    useMultiPartFixture();

    it("selects a full-video label independently for each page", async () => {
        await insert("multipart-full-1", "1", 100, 1);
        await insert("multipart-full-2", "2", 200, 2);
        await db.prepare("run", `UPDATE "sponsorTimes" SET "startTime" = 0, "endTime" = 0, "actionType" = 'full' WHERE "videoID" = ?`, [
            videoID,
        ]);
        await db.prepare("run", `UPDATE "sponsorTimes" SET "locked" = 1 WHERE "UUID" = 'multipart-full-1'`);
        const labels = await queryVideoLabelsByVideoID(videoID, service);
        assert.deepStrictEqual(labels.map((label) => label.cid).sort(), ["1", "2"]);
        const hashLabels = await queryVideoLabelsByHash(prefix, service);
        assert.deepStrictEqual(hashLabels[videoID].segments.map((label) => label.cid).sort(), ["1", "2"]);
    });

    it("does not expose another page's shadow segment submitted at the same time", async () => {
        await insert("multipart-shadow-1", "1", 100, 777);
        await insert("multipart-shadow-2", "2", 200, 777);
        await db.prepare("run", `UPDATE "sponsorTimes" SET "shadowHidden" = 1 WHERE "videoID" = ?`, [videoID]);
        for (const [cid, address] of [
            ["1", ip],
            ["2", "127.0.0.2"],
        ]) {
            await privateDB.prepare(
                "run",
                `INSERT INTO "sponsorTimes" ("videoID", "cid", "hashedIP", "timeSubmitted", "service") VALUES(?, ?, ?, 777, ?)`,
                [videoID, cid, getHash(address + config.globalSalt), service],
            );
        }
        const result = await querySegmentsByHash(
            prefix,
            {
                service,
                categories: ["sponsor" as Category],
                actionTypes: [ActionType.Skip],
            },
            ip,
        );
        assert.deepStrictEqual(
            result.videos[videoID].segments.map((segment) => segment.cid),
            ["1"],
        );
    });
});
