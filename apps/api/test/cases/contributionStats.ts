import assert from "assert";
import sinon from "sinon";
import { config } from "../../src/config";
import { db, privateDB } from "../../src/databases/databases";
import { contributionDate } from "../../src/routes/getContributionStats";
import redis from "../../src/service/redis/redis";
import { contributionStatsKey } from "../../src/service/redis/redisKeys";
import { QueryCacher } from "../../src/utils/queryCacher";
import { getCategoryConfigSignature } from "../../src/config/categories";
import { client } from "../utils/httpClient";

describe("contribution statistics", () => {
    const user = "a".repeat(64);
    const now = Date.parse("2026-10-30T03:00:00Z");
    let clock: sinon.SinonStub;
    const fakeRedis = new Map<string, { value: string; expires: number }>();
    let redisGet: sinon.SinonStub;
    let redisSet: sinon.SinonStub;
    async function clearCache() {
        fakeRedis.clear();
        if (config.redis?.enabled) await redis.delPattern("contributions.stats.v7.*");
    }
    let previous: typeof config.contributionStats;
    const read = (params = {}) =>
        client.get("/api/contributionStats", { params: { publicUserID: user, year: "2026", ...params }, validateStatus: () => true });
    beforeEach(async () => {
        previous = config.contributionStats;
        config.contributionStats = { enabled: true, collectionStartedAt: "2026-10-28T12:00:00Z" };
        await clearCache();
        clock = sinon.stub(Date, "now").returns(now);
        if (!config.redis?.enabled) {
            redisGet = sinon.stub(redis, "getWithCache").callsFake((key) => {
                const item = fakeRedis.get(String(key));
                return Promise.resolve(item && item.expires > Date.now() ? item.value : null);
            });
            redisSet = sinon.stub(redis, "setExWithCache").callsFake((key, seconds, value) => {
                fakeRedis.set(String(key), { value: String(value), expires: Date.now() + seconds * 1000 });
                return Promise.resolve("OK");
            });
        }

        await db.prepare("run", `DELETE FROM "sponsorTimes" WHERE "userID" = ?`, [user]);
        await privateDB.prepare("run", `DELETE FROM "segment_daily_stats" WHERE "contributor_public_id" = ?`, [user]);
    });
    afterEach(async () => {
        clock.restore();
        redisGet?.restore();
        redisSet?.restore();
        config.contributionStats = previous;
        await clearCache();
    });
    async function seed() {
        for (const [id, time] of [
            ["before", Date.parse("2026-10-28T15:59:59Z")],
            ["after", Date.parse("2026-10-28T16:00:00Z")],
        ] as const) {
            await db.prepare(
                "run",
                `INSERT INTO "sponsorTimes"
                ("videoID","cid","startTime","endTime","UUID","userID","timeSubmitted","category","actionType","service","hashedVideoID","votes","locked","views","videoDuration","shadowHidden","hidden")
                VALUES ('demo','1',0,20,?,?,?,'sponsor','skip','YouTube','hash',1,0,0,100,0,0)`,
                [id, user, time],
            );
        }
        await privateDB.prepare(
            "run",
            `INSERT INTO "segment_daily_stats"
            ("stat_date","service","segment_uuid","contributor_public_id","category","action_type","skip_count","saved_ms","updated_at")
            VALUES ('2026-10-29','YouTube','deleted-segment',?,'sponsor','skip',12,240000,?)`,
            [user, now],
        );
    }
    it("aggregates across Beijing midnight and keeps impact after segment deletion", async () => {
        await seed();
        const r = await read();
        assert.equal(r.status, 200);
        assert.deepEqual(r.data.submissions, [
            { date: "2026-10-28", count: 1 },
            { date: "2026-10-29", count: 1 },
        ]);
        assert.deepEqual(
            r.data.impact.find((d: any) => d.date === "2026-10-29"),
            { date: "2026-10-29", skips: 12, savedMs: 240000, status: "complete" },
        );
        assert.equal(r.data.categories[0].skips, 12);
        assert(!JSON.stringify(r.data).includes("deleted-segment"));
        assert.equal(contributionDate(Date.parse("2026-10-28T16:00:00Z")), "2026-10-29");
    });
    it("returns lifetime feedback independently of the calendar year and daily coverage", async () => {
        await seed();
        await db.prepare("run", `UPDATE "sponsorTimes" SET "views"=100 WHERE "UUID"='before'`);
        const { data } = await read({ year: "2025" });
        assert.equal(data.lifetime.submissions, 2);
        assert.equal(data.lifetime.skips, 100);
        assert.equal(data.lifetime.savedMs, 2000000);
        assert.equal(data.lifetime.usedSegments, 1);
        assert.equal(data.recentSubmissions.length, 2);
        assert.equal(data.recentSubmissions[0].uuid, "after");
        assert.equal(data.historicalTopSegments.bySkips[0].uuid, "before");
        assert.equal(data.fullCollectionStart, "2026-10-29");
        assert.deepEqual(data.submissions, []);
    });
    it("matches popup totals including non-skip views and caps lifetime duration", async () => {
        await seed();
        await db.prepare("run", `UPDATE "sponsorTimes" SET "views"=10,"endTime"=10000,"hidden"=1 WHERE "UUID"='before'`);
        await db.prepare("run", `UPDATE "sponsorTimes" SET "views"=100,"actionType"='mute' WHERE "UUID"='after'`);
        const { data } = await read();
        assert.equal(data.lifetime.submissions, 2);
        assert.equal(data.lifetime.skipSegments, 1);
        assert.equal(data.lifetime.skips, 110);
        assert.equal(data.lifetime.usedSegments, 1);
        assert.equal(data.lifetime.savedMs, 10 * (config.maxRewardTimePerSegmentInSeconds ?? 600) * 1000 + 2000000);
        assert.equal(data.recentSubmissions[0].skips, null);
        assert.equal(data.recentSubmissions[1].status, "hidden");
        assert.equal(data.historicalTopSegments.bySkips.length, 0);
        config.contributionStats.collectionStartedAt = "2026-10-28T16:00:00Z";
        assert.equal((await read()).data.fullCollectionStart, "2026-10-29");
    });
    it("matches popup counts and totals with low votes, manual hiding and shadow hiding", async () => {
        await seed();
        await privateDB.prepare(
            "run",
            `INSERT INTO "segment_daily_stats" VALUES
            ('2026-10-29','YouTube','before',?,'sponsor','skip',5,100000,?)`,
            [user, now],
        );
        for (const banned of [false, true]) {
            if (banned) await db.prepare("run", `INSERT INTO "shadowBannedUsers" ("userID") VALUES (?)`, [user]);
            try {
                await db.prepare("run", `UPDATE "sponsorTimes" SET "shadowHidden"=1,"views"=5 WHERE "UUID"='before'`);
                await db.prepare("run", `UPDATE "sponsorTimes" SET "hidden"=1,"views"=3 WHERE "UUID"='after'`);
                await clearCache();
                const { data } = await read();
                const popup = await client.get("/api/userInfo", {
                    params: { publicUserID: user, values: JSON.stringify(["segmentCount", "minutesSaved", "viewCount"]) },
                });
                assert.equal(data.lifetime.usedSegments, 1);
                assert.equal(data.lifetime.skipSegments, 1);
                assert.equal(data.lifetime.skips, 3);
                assert.equal(data.lifetime.savedMs, 60000);
                const stats = await client.get("/api/userStats", { params: { publicUserID: user } });
                assert.equal(stats.data.overallStats.minutesSaved, popup.data.minutesSaved);
                assert.equal(data.recentSubmissions.find((r: any) => r.uuid === "before").skips, 0);
                assert.equal(data.impact.find((r: any) => r.date === "2026-10-29").skips, 12);
                assert.equal(data.categories[0].savedMs, 240000);
                assert.equal(data.lifetime.submissions, popup.data.segmentCount);
                assert.equal(data.lifetime.skips, popup.data.viewCount);
                assert.equal(data.lifetime.savedMs, Math.round(popup.data.minutesSaved * 60000));
                assert.equal(data.recentSubmissions.find((r: any) => r.uuid === "before").status, "visible");
                if (banned) assert.equal(data.lifetime.positiveSegments, 1);
                await db.prepare("run", `UPDATE "sponsorTimes" SET "votes"=-2 WHERE "UUID"='after'`);
                await clearCache();
                const changed = (await read()).data;
                assert.equal(changed.lifetime.submissions, banned ? 1 : 0);
                assert.equal(changed.lifetime.usedSegments, 0);
                assert.equal(changed.lifetime.skips, 0);
                assert.equal(changed.lifetime.savedMs, 0);
                assert.equal(
                    changed.submissions.reduce((n: number, d: any) => n + d.count, 0),
                    banned ? 1 : 0,
                );
                await db.prepare("run", `UPDATE "sponsorTimes" SET "votes"=1 WHERE "UUID"='after'`);
            } finally {
                if (banned) await db.prepare("run", `DELETE FROM "shadowBannedUsers" WHERE "userID"=?`, [user]);
            }
        }
    });
    it("serves isolated lightweight calendar responses without impact/ranking queries", async () => {
        await seed();
        const spy = sinon.spy(privateDB, "prepare");
        try {
            const { data, status } = await read({ fields: "calendar" });
            assert.equal(status, 200);
            assert.equal(data.submissions.length, 2);
            assert.deepEqual(Object.keys(data).sort(), ["apiVersion", "publicUserID", "year", "today", "submissions"].sort());
            assert(!spy.args.some((args) => String(args[1]).includes("segment_daily_stats")));
            assert((await read()).data.lifetime);
            assert.equal((await read({ fields: "unknown" })).status, 400);
        } finally {
            spy.restore();
        }
    });
    it("handles 25000 submissions within the query budget, with lightweight calendar reads", async function () {
        if (!config.postgres?.enabled) return this.skip();
        this.timeout(20000);
        await seed();
        await db.prepare(
            "run",
            `INSERT INTO "sponsorTimes"
            ("videoID","cid","startTime","endTime","UUID","userID","timeSubmitted","category","actionType","service","hashedVideoID","votes","locked","views","videoDuration","shadowHidden","hidden")
            SELECT 'demo','1',0,20,'large-review-'||n,?,?,'sponsor','skip','YouTube','hash',1,0,n,100,0,0 FROM generate_series(1,25000) n`,
            [user, now],
        );
        try {
            for (const params of [{}, { fields: "calendar" }]) {
                const start = process.hrtime.bigint();
                const response = await read(params);
                const ms = Number(process.hrtime.bigint() - start) / 1e6;
                assert.equal(response.status, 200);
                console.log(`25000 submissions ${params.fields ?? "full"}: ${ms.toFixed(1)}ms`);
                assert(ms < 3000);
            }
        } finally {
            await db.prepare("run", `DELETE FROM "sponsorTimes" WHERE "userID"=? AND "UUID" LIKE 'large-review-%'`, [user]);
        }
    });
    it("distinguishes unavailable, zero, and partial days", async () => {
        const { data } = await read();
        assert.equal(data.impact.find((d: any) => d.date === "2026-10-27").skips, null);
        assert.equal(data.impact.find((d: any) => d.date === "2026-10-28").status, "partial");
        assert.equal(data.impact.find((d: any) => d.date === "2026-10-29").skips, 0);
        assert.equal(data.impact[89].status, "partial");
        assert.equal(data.impact.length, 90);
    });
    it("validates public IDs and bounded years", async () => {
        for (const params of [{ publicUserID: "private-id" }, { year: "9999" }, { year: "2026x" }, { year: ["2025", "2026"] }])
            assert.equal((await read(params)).status, 400);
    });
    it("does not mix contributors", async () => {
        await seed();
        const { data } = await read({ publicUserID: "b".repeat(64) });
        assert.equal(data.submissions.length, 0);
        assert.equal(data.categories.length, 0);
        assert.equal(data.impact.filter((d: any) => d.skips > 0).length, 0);
    });
    it("ranks the full seven-day candidate set before limiting, merges categories and excludes unavailable segments", async () => {
        await seed();
        for (let i = 0; i < 14; i++) {
            const id = `rank-${i.toString().padStart(2, "0")}`;
            await db.prepare(
                "run",
                `INSERT INTO "sponsorTimes"
                ("videoID","cid","startTime","endTime","UUID","userID","timeSubmitted","category","actionType","service","hashedVideoID","votes","locked","views","videoDuration","shadowHidden","hidden")
                VALUES ('BV1xx411c7mD','1',5,30,?, ?,?,'sponsor','skip','YouTube','hash',1,0,0,100,0,?)`,
                [id, user, now, i === 13 ? 1 : 0],
            );
            for (const category of ["sponsor", "intro"])
                await privateDB.prepare(
                    "run",
                    `INSERT INTO "segment_daily_stats"
                ("stat_date","service","segment_uuid","contributor_public_id","category","action_type","skip_count","saved_ms","updated_at")
                VALUES ('2026-10-29','YouTube',?,?,?,'skip',?,?,?)`,
                    [id, user, category, i + 1, (14 - i) * 1000, now],
                );
        }
        const { data } = await read();
        assert.equal(data.topSegments.bySkips.length, 10);
        assert.equal(data.topSegments.bySavedMs.length, 10);
        assert.equal(data.topSegments.bySkips[0].uuid, "rank-12");
        assert.equal(data.topSegments.bySkips[0].skips, 26);
        assert.equal(data.topSegments.bySavedMs[0].uuid, "rank-00");
        assert.equal(data.topSegments.bySavedMs[0].savedMs, 28000);
        assert(!JSON.stringify(data.topSegments).includes("rank-13"));
        assert(!JSON.stringify(data.topSegments).includes("deleted-segment"));
        await clearCache();
        config.contributionStats.collectionStartedAt = "2026-10-01T00:00:00Z";
        await privateDB.prepare("run", `UPDATE "segment_daily_stats" SET "stat_date" = '2026-10-23' WHERE "contributor_public_id" = ?`, [
            user,
        ]);
        assert.equal((await read()).data.topSegments.bySkips.length, 0);
    });
    it("returns today's submission count independently of the calendar year", async () => {
        await seed();
        await db.prepare("run", `UPDATE "sponsorTimes" SET "timeSubmitted" = ? WHERE "UUID" = 'after'`, [now]);
        const oldYear = (await read({ year: "2025" })).data;
        assert.equal(oldYear.todaySubmissions, 1);
        assert.equal(oldYear.submissions.length, 0);
        assert.equal(oldYear.apiVersion, 1);
    });
    it("includes stored video part and title without external API lookups", async () => {
        await seed();
        await privateDB.prepare(
            "run",
            `UPDATE "segment_daily_stats" SET "segment_uuid" = 'after' WHERE "segment_uuid" = 'deleted-segment'`,
        );
        await db.prepare(
            "run",
            `INSERT INTO "videoInfo" ("videoID", "cid", "channelID", "title", "part", "published")
            VALUES ('demo','1','channel','part title',3,0) ON CONFLICT ("videoID", "cid") DO UPDATE SET "part" = 3, "title" = 'part title'`,
        );
        const segment = (await read()).data.topSegments.bySkips[0];
        assert.equal(segment.cid, "1");
        assert.equal(segment.part, 3);
        assert.equal(segment.title, "part title");
    });
    it("rejects ambiguous and future coverage configuration", async () => {
        for (const value of ["2026-10-01", "not a timestamp", "2026-02-30T00:00:00Z", "2099-01-01T00:00:00Z"]) {
            config.contributionStats.collectionStartedAt = value;
            assert.equal((await read()).status, 503);
        }
    });
    it("admits a growing pool but rejects a genuinely saturated pool", async function () {
        if (!("getStats" in db)) return this.skip();
        const spy = sinon.stub(db as any, "getStats").returns({ pool: { total: 1, idle: 0, waiting: 1 } });
        try {
            assert.equal((await read()).status, 200);
            await clearCache();
            spy.returns({ pool: { total: config.postgres.max || 10, idle: 0, waiting: 1 } });
            const busy = await read();
            assert.equal(busy.status, 503);
            assert.equal(busy.headers["cache-control"], "no-store");
        } finally {
            spy.restore();
        }
    });
    it("fails closed when collection coverage is not configured", async () => {
        (config.contributionStats as any).enabled = "false";
        assert.equal((await read()).status, 503);
        config.contributionStats.enabled = true;
        config.contributionStats.collectionStartedAt = null;
        assert.equal((await read()).status, 503);
    });
    it("uses a bounded cached response rather than recomputing on every request", async () => {
        const first = await read();
        await seed();
        assert.deepEqual((await read()).data, first.data);
        await clearCache();
        assert.equal((await read()).data.categories.length, 1);
    });
    it("caps CDN TTL at the same window boundary and refreshes after expiry", async () => {
        const first = await read();
        assert.equal(first.headers["cache-control"], "public, max-age=60, s-maxage=300");
        assert.equal(first.headers["cloudflare-cdn-cache-control"], "public, max-age=300, must-revalidate");
        await seed();
        clock.returns(now + 60000);
        const cached = await read();
        assert.equal(cached.headers["cache-control"], "public, max-age=60, s-maxage=240");
        assert.deepEqual(cached.data, first.data);
        clock.returns(now + 300000);
        assert.equal((await read()).data.categories.length, 1);
    });
    it("uses distinct caches for calendar years, coverage and midnight", async () => {
        await seed();
        assert.equal((await read({ year: "2025" })).data.submissions.length, 0);
        assert.equal((await read()).data.submissions.length, 2);
        config.contributionStats.collectionStartedAt = "2026-10-30T00:00:00Z";
        assert.equal((await read()).data.impact.find((d: any) => d.date === "2026-10-29").skips, null);
        clock.returns(Date.parse("2026-10-30T15:59:59Z"));
        assert.equal((await read()).headers["cache-control"], "public, max-age=1, s-maxage=1");
        clock.returns(Date.parse("2026-10-30T16:00:00Z"));
        assert.equal((await read()).data.today, "2026-10-31");
    });
    it("does not mark errors as cacheable", async () => {
        assert.equal((await read({ year: "9999" })).headers["cache-control"], "no-store");
        assert.equal((await read({ year: "9999" })).headers["cloudflare-cdn-cache-control"], "no-store");
        config.contributionStats.enabled = false;
        assert.equal((await read()).headers["cache-control"], "no-store");
    });
    it("coalesces concurrent requests into one PostgreSQL read transaction", async function () {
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
    it("stores a shared Redis response with an expiry", async function () {
        if (!config.redis?.enabled) return this.skip();
        await read();
        const key = contributionStatsKey(user, 2026, Math.floor(now / 300000), config.contributionStats.collectionStartedAt);
        assert((await redis.ttl(key)) > 0 && (await redis.ttl(key)) <= 300);
        const cached = JSON.parse(await redis.getWithCache(key));
        assert.equal(cached.publicUserID, user);
        const stub = sinon
            .stub(db as any, "transaction" in db ? "transaction" : "prepare")
            .rejects(new Error("DB must not run on a cache hit"));
        try {
            assert.equal((await read()).status, 200);
            assert.equal(stub.callCount, 0);
        } finally {
            stub.restore();
        }
    });
    it("falls back to a bounded database read if Redis is unavailable", async () => {
        const failure = config.redis?.enabled
            ? sinon.stub(redis, "getWithCache").rejects(new Error("test Redis unavailable"))
            : redisGet.rejects(new Error("test Redis unavailable"));
        try {
            await seed();
            const reply = await read();
            assert.equal(reply.status, 200);
            assert.equal(reply.data.categories.length, 1);
        } finally {
            if (config.redis?.enabled) failure.restore();
        }
    });
    it("does not accept another endpoint's segment ETag for dashboard data", async () => {
        const spy = sinon.stub(QueryCacher, "getKeyLastModified").resolves(new Date(12345));
        try {
            const reply = await client.get("/api/contributionStats", {
                params: { publicUserID: user },
                headers: { "If-None-Match": `"skipSegments;abc;YouTube;12345;${getCategoryConfigSignature()}"` },
            });
            assert.equal(reply.status, 200);
            assert.equal(spy.callCount, 0);
        } finally {
            spy.restore();
        }
    });
    it("returns 503 instead of false zeroes on query failure", async () => {
        const stub = sinon.stub(db, "prepare").rejects(new Error("test unavailable"));
        // PostgreSQL uses a transaction executor, so force that path to fail too.
        const tx = "transaction" in db ? sinon.stub(db as any, "transaction").rejects(new Error("test unavailable")) : null;
        try {
            assert.equal((await read()).status, 503);
        } finally {
            stub.restore();
            tx?.restore();
        }
    });
});
