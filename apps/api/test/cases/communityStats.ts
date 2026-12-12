import assert from "assert";
import sinon from "sinon";
import { config } from "../../src/config";
import { db, privateDB } from "../../src/databases/databases";
import redis from "../../src/service/redis/redis";
import { client } from "../utils/httpClient";

describe("community statistics", () => {
    const now = Date.parse("2026-11-01T03:00:00Z");
    const ids = ["a".repeat(64), "b".repeat(64), "c".repeat(64)];
    let clock: sinon.SinonStub;
    let get: sinon.SinonStub;
    let set: sinon.SinonStub;
    let previous: typeof config.contributionStats;
    const cache = new Map<string, string>();
    const read = (params = {}) => client.get("/api/communityStats", { params, validateStatus: () => true });
    async function clear() {
        cache.clear();
        if (config.redis?.enabled) await redis.delPattern("community.stats.v4.*");
    }
    async function segment(id: string, user: string, time: number, video: string, hidden = 0) {
        await db.prepare(
            "run",
            `INSERT INTO "sponsorTimes"
            ("UUID","userID","videoID","cid","startTime","endTime","timeSubmitted","category","actionType","service","hashedVideoID","votes","locked","views","videoDuration","shadowHidden","hidden")
            VALUES (?,?,?,'1',0,30,?,'sponsor','skip','YouTube','community-hash',1,0,0,100,0,?)`,
            [id, user, video, time, hidden],
        );
    }
    async function daily(uuid: string, user: string, skips: number, ms: number, date = "2026-11-01") {
        await privateDB.prepare("run", `INSERT INTO "segment_daily_stats" VALUES (?,'YouTube',?,?,'sponsor','skip',?,?,?)`, [
            date,
            uuid,
            user,
            skips,
            ms,
            now,
        ]);
    }
    beforeEach(async () => {
        previous = config.contributionStats;
        config.contributionStats = { enabled: true, collectionStartedAt: "2026-10-29T13:42:52Z" };
        await clear();
        clock = sinon.stub(Date, "now").returns(now);
        if (!config.redis?.enabled) {
            get = sinon.stub(redis, "getWithCache").callsFake((key) => Promise.resolve(cache.get(String(key)) ?? null));
            set = sinon.stub(redis, "setExWithCache").callsFake((key, _ttl, value) => {
                cache.set(String(key), String(value));
                return Promise.resolve("OK");
            });
        }
        await privateDB.prepare("run", 'DELETE FROM "segment_daily_stats"');
        await db.prepare("run", `DELETE FROM "sponsorTimes" WHERE "UUID" LIKE 'community-%'`);
        for (const id of ids) await db.prepare("run", 'DELETE FROM "userNames" WHERE "userID"=?', [id]);
        await db.prepare("run", 'INSERT INTO "userNames" ("userID","userName") VALUES (?,?)', [ids[0], "社区甲"]);
        await segment("community-old", ids[0], now - 3 * 86400000, "video-old");
        await segment("community-a1", ids[0], now, "video-a");
        await segment("community-a2", ids[0], now, "video-a");
        await segment("community-b1", ids[1], now, "video-b");
        await segment("community-hidden", ids[2], now, "video-hidden", 1);
        await segment("community-future", ids[2], now + 86400000, "video-future");
        await daily("community-old", ids[0], 5, 100000);
        await daily("community-b1", ids[1], 20, 50000);
        await daily("community-hidden", ids[2], 100, 1000000);
        await daily("community-yesterday", ids[0], 1000, 999999, "2026-10-31");
    });
    afterEach(async () => {
        clock.restore();
        get?.restore();
        set?.restore();
        config.contributionStats = previous;
        await clear();
    });
    it("shares today's community totals and ranks saved time and current submissions", async () => {
        const r = await read();
        assert.equal(r.status, 200);
        assert.equal(r.data.today, "2026-11-01");
        assert.deepEqual(r.data.totals, { skips: 125, savedMs: 1150000, contributors: 3 });
        assert.equal(r.data.topSaved[0].publicUserID, ids[0]);
        assert.equal(r.data.topSaved[0].userName, "社区甲");
        assert.equal(r.data.topSaved[1].publicUserID, ids[1]);
        assert.equal(r.data.topSaved[1].userName, ids[1]);
        assert.equal(r.data.topSaved.length, 2);
        assert.equal(r.data.topSubmissions[0].submissions, 2);
        assert.equal(r.data.topSubmissions[0].videos, 1);
        assert.equal(r.data.topSubmissions.length, 2);
        assert.equal(r.data.topSubmissions[1].userName, ids[1]);
        assert.equal(r.headers["cache-control"], "public, max-age=60, s-maxage=300");
    });
    it("ranks today's visible segments by skips with nullable metadata", async () => {
        const r = await read();
        assert.equal(r.status, 200);
        assert.deepEqual(
            r.data.topSegments.map((row: any) => row.uuid),
            ["community-b1", "community-old"],
        );
        assert.equal(r.data.topSegments[0].skips, 20);
        assert.equal(r.data.topSegments[0].title, null);
        assert.equal(r.data.topSegments[0].part, null);
        assert.equal(r.data.topSegments[1].skips, 5); // Yesterday's counts must not enter today's ranking.
    });
    it("combines category snapshots before selecting ten, with deterministic ties and bounded metadata", async () => {
        const video = "BV1cm411c7mD";
        await db.prepare("run", 'DELETE FROM "videoInfo" WHERE "videoID"=?', [video]);
        await db.prepare(
            "run",
            `INSERT INTO "videoInfo" ("videoID","cid","channelID","part","title","published") VALUES (?,'1','community-test',3,'社区榜单测试',0)`,
            [video],
        );
        for (let i = 0; i < 12; i++) {
            const uuid = `community-top-${String(i).padStart(2, "0")}`;
            await segment(uuid, ids[0], now - 86400000, video);
            await daily(uuid, ids[0], 1000, i === 11 ? 200000 : 100000);
        }
        await privateDB.prepare(
            "run",
            `INSERT INTO "segment_daily_stats" VALUES ('2026-11-01','YouTube','community-top-00',?,'intro','skip',5,10,?)`,
            [ids[0], now],
        );
        const r = await read();
        assert.equal(r.status, 200);
        assert.equal(r.data.topSegments.length, 10);
        assert.deepEqual(
            r.data.topSegments.map((row: any) => row.uuid),
            [
                "community-top-00",
                "community-top-11",
                ...Array.from({ length: 8 }, (_, i) => `community-top-${String(i + 1).padStart(2, "0")}`),
            ],
        );
        assert.equal(r.data.topSegments[0].skips, 1005);
        assert(r.data.topSegments.every((row: any) => row.title === "社区榜单测试" && row.part === 3));
        await db.prepare("run", 'DELETE FROM "videoInfo" WHERE "videoID"=?', [video]);
    });
    it("excludes archived shadow-hidden skips from the community total", async () => {
        const uuid = "archived-shadow-fixture";
        await db.prepare(
            "run",
            `INSERT INTO "archivedSponsorTimes"
            ("UUID","userID","videoID","startTime","endTime","timeSubmitted","votes","views","shadowHidden")
            VALUES (?,?,'video',0,30,?,0,2,1)`,
            [uuid, ids[0], now],
        );
        try {
            await daily(uuid, ids[0], 2, 60000);
            const response = await read();
            assert.deepEqual(response.data.totals, { skips: 125, savedMs: 1150000, contributors: 3 });
        } finally {
            await db.prepare("run", 'DELETE FROM "archivedSponsorTimes" WHERE "UUID"=?', [uuid]);
        }
    });
    it("excludes removed, shadow-hidden, downvoted, wrong-action and mismatched-owner segments", async () => {
        for (const type of ["shadowHidden", "votes", "actionType", "owner", "deleted"]) {
            const uuid = `community-filter-${type}`;
            await segment(uuid, ids[0], now, "filtered-video");
            await daily(uuid, ids[0], 5000, 1000000);
            if (type === "deleted") await db.prepare("run", 'DELETE FROM "sponsorTimes" WHERE "UUID"=?', [uuid]);
            else if (type === "owner") await db.prepare("run", 'UPDATE "sponsorTimes" SET "userID"=? WHERE "UUID"=?', [ids[1], uuid]);
            else
                await db.prepare("run", `UPDATE "sponsorTimes" SET "${type}"=? WHERE "UUID"=?`, [
                    type === "actionType" ? "mute" : type === "votes" ? -2 : 1,
                    uuid,
                ]);
        }
        const r = await read();
        assert.equal(r.status, 200);
        assert.equal(r.data.totals.skips, 20125);
        assert.equal(r.data.totals.savedMs, 5150000);
        assert.deepEqual(
            r.data.topSegments.map((row: any) => row.uuid),
            ["community-b1", "community-old"],
        );
    });
    it("uses the public ID in both rankings when the stored name is blank", async () => {
        for (const name of ["", "   "]) {
            await db.prepare("run", 'DELETE FROM "userNames" WHERE "userID"=?', [ids[1]]);
            await db.prepare("run", 'INSERT INTO "userNames" ("userID","userName") VALUES (?,?)', [ids[1], name]);
            await clear();
            const r = await read();
            assert.equal(r.status, 200);
            for (const ranking of [r.data.topSaved, r.data.topSubmissions]) {
                assert.equal(ranking.find((row: any) => row.publicUserID === ids[1]).userName, ids[1]);
                assert.equal(ranking.find((row: any) => row.publicUserID === ids[0]).userName, "社区甲");
            }
        }
    });
    it("limits both rankings to five and resolves ties by public ID", async () => {
        for (let i = 4; i <= 10; i++) {
            const id = i.toString(16).padStart(64, "0");
            for (let n = 0; n < 3; n++) await segment(`community-tie-${i}-${n}`, id, now, `video-${n}`);
            await daily(`community-tie-${i}-0`, id, 30, 2000000);
        }
        const r = await read();
        assert.equal(r.data.topSaved.length, 5);
        assert.equal(r.data.topSubmissions.length, 5);
        assert.deepEqual(
            r.data.topSaved.map((row: any) => row.publicUserID),
            [4, 5, 6, 7, 8].map((i) => i.toString(16).padStart(64, "0")),
        );
        assert.deepEqual(
            r.data.topSubmissions.map((row: any) => row.publicUserID),
            r.data.topSaved.map((row: any) => row.publicUserID),
        );
    });
    it("excludes internal and malformed IDs before ranking without discarding community saved time", async () => {
        for (const [i, id] of ["PORT", "g".repeat(64), "A".repeat(64), ""].entries()) {
            for (let n = 0; n < 3; n++) await segment(`community-internal-${i}-${n}`, id, now, `internal-video-${n}`);
            await daily(`community-internal-${i}-0`, id, 1000, 9000000);
        }
        const r = await read();
        assert.equal(r.status, 200);
        assert.deepEqual(
            r.data.topSaved.map((row: any) => row.publicUserID),
            [ids[0], ids[1]],
        );
        assert.deepEqual(
            r.data.topSubmissions.map((row: any) => row.publicUserID),
            [ids[0], ids[1]],
        );
        assert.deepEqual(r.data.totals, { skips: 4125, savedMs: 37150000, contributors: 3 });
    });
    it("ignores caller identity so all visitors share one cached snapshot", async () => {
        const first = await read();
        await daily("community-extra", ids[0], 1, 1);
        assert.deepEqual((await read({ publicUserID: ids[1] })).data, first.data);
    });
    it("refreshes at a cache boundary and does not stack downstream TTLs", async () => {
        await read();
        await daily("community-extra", ids[0], 1, 1);
        clock.returns(now + 60000);
        assert.equal((await read()).headers["cache-control"], "public, max-age=60, s-maxage=240");
        clock.returns(now + 300000);
        assert.equal((await read()).data.totals.skips, 126);
    });
    it("uses Beijing midnight and returns an honest empty day", async () => {
        await read();
        clock.returns(Date.parse("2026-11-01T16:00:00Z"));
        const r = await read();
        assert.equal(r.data.today, "2026-11-02");
        assert.equal(r.data.totals.skips, 0);
        assert.deepEqual(r.data.topSaved, []);
        assert.deepEqual(r.data.topSubmissions, []);
        assert.deepEqual(r.data.topSegments, []);
    });
    it("coalesces simultaneous misses into a single calculation", async function () {
        if (!("transaction" in db)) return this.skip();
        const spy = sinon.spy(db as any, "transaction");
        try {
            const replies = await Promise.all(Array.from({ length: 8 }, () => read()));
            assert(replies.every((r) => r.status === 200));
            assert.equal(spy.callCount, 1);
        } finally {
            spy.restore();
        }
    });
    it("fails closed when disabled or coverage is invalid", async () => {
        for (const value of [null, "bad", "2026-02-30T00:00:00Z", "2099-01-01T00:00:00Z"]) {
            config.contributionStats.collectionStartedAt = value;
            const r = await read();
            assert.equal(r.status, 503);
            assert.equal(r.headers["cache-control"], "no-store");
        }
    });
    it("keeps mirror roles unavailable", async () => {
        const before = config.readOnly;
        config.readOnly = true;
        try {
            assert.equal((await read()).status, 503);
        } finally {
            config.readOnly = before;
        }
    });
    it("returns uncached errors and recovers after a failed query", async () => {
        const stub = sinon.stub(db as any, "transaction" in db ? "transaction" : "prepare").rejects(new Error("local test"));
        try {
            const r = await read();
            assert.equal(r.status, 503);
            assert.equal(r.headers["cloudflare-cdn-cache-control"], "no-store");
        } finally {
            stub.restore();
        }
        assert.equal((await read()).status, 200);
    });
});
