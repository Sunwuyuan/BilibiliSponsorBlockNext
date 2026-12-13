import { db } from "../../src/databases/databases";
import { getHash } from "../../src/utils/HashCacheUtil";
import { IDatabase } from "../../src/databases/IDatabase";
import assert from "assert";
import { client } from "../utils/httpClient";

async function dbSponsorTimesAdd(db: IDatabase, videoID: string, startTime: number, endTime: number, UUID: string, category: string) {
    const votes = 0,
        userID = 0,
        timeSubmitted = 0,
        views = 0,
        shadowHidden = 0,
        hidden = 0,
        hashedVideoID = `hash_${UUID}`;
    await db.prepare(
        "run",
        `INSERT INTO
        "sponsorTimes" ("videoID", "startTime", "endTime", "votes", "UUID",
        "userID", "timeSubmitted", "views", "category", "shadowHidden", "hashedVideoID", "hidden")
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [videoID, startTime, endTime, votes, UUID, userID, timeSubmitted, views, category, shadowHidden, hashedVideoID, hidden],
    );
}

describe("postPurgeAllSegments", function () {
    const privateVipUserID = "VIPUser-purgeAll";
    const vipUserID = getHash(privateVipUserID);
    const endpoint = "/api/purgeAllSegments";
    const purge = (videoID: string, userID: string) => client.post(endpoint, { videoID, userID });

    before(async function () {
        // startTime and endTime get set in beforeEach for consistency
        await dbSponsorTimesAdd(db, "vsegpurge01", 0, 1, "vsegpurgetest01uuid01", "intro");
        await dbSponsorTimesAdd(db, "vsegpurge01", 0, 2, "vsegpurgetest01uuid02", "sponsor");
        await dbSponsorTimesAdd(db, "vsegpurge01", 0, 3, "vsegpurgetest01uuid03", "interaction");
        await dbSponsorTimesAdd(db, "vsegpurge01", 0, 4, "vsegpurgetest01uuid04", "outro");
        await dbSponsorTimesAdd(db, "vseg-not-purged01", 0, 5, "vsegpurgetest01uuid05", "outro");
        await dbSponsorTimesAdd(db, "vsegpurge01", 0, 5, "vsegpurgetest01uuid06", "outro");
        await db.prepare("run", `UPDATE "sponsorTimes" SET "service" = 'Other' WHERE "UUID" = ?`, ["vsegpurgetest01uuid06"]);
        await db.prepare("run", `INSERT INTO "vipUsers" ("userID") VALUES (?)`, [vipUserID]);
    });

    it("Reject non-VIP user", function (done) {
        purge("vsegpurge01", "segshift_randomuser001")
            .then((res) => {
                assert.strictEqual(res.status, 403);
                done();
            })
            .catch((err) => done(err));
    });

    it("hides every segment for the target video and service", async function () {
        const res = await purge("vsegpurge01", privateVipUserID);
        assert.strictEqual(res.status, 200);
        const rows = await db.prepare(
            "all",
            `SELECT "hidden" FROM "sponsorTimes"
            WHERE "videoID" IN (?, ?) ORDER BY "UUID"`,
            ["vsegpurge01", "vseg-not-purged01"],
        );
        assert.deepStrictEqual(
            rows.map((row: { hidden: number }) => row.hidden),
            [1, 1, 1, 1, 0, 0],
        );
    });

    it("Should return 400 if missing body", function (done) {
        client
            .post(endpoint, {})
            .then((res) => {
                assert.strictEqual(res.status, 400);
                done();
            })
            .catch((err) => done(err));
    });
});
