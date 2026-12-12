import assert from "assert";
import sinon from "sinon";
import { db, privateDB } from "../../src/databases/databases";
import { Postgres } from "../../src/databases/Postgres";
import { getHash } from "../../src/utils/HashCacheUtil";
import { config } from "../../src/config";
import { client } from "../utils/httpClient";

// SQLite verifies values only; transactional guarantees belong to PostgreSQL.
describe("viewedVideoSponsorTime daily collection", () => {
    const UUID = "daily-view-segment";
    const receivedAt = Date.parse("2026-10-26T08:00:00.000Z");
    let clock: sinon.SinonStub;

    async function addSegment(id = UUID, action = "skip", owner = "daily-view-owner") {
        await db.prepare(
            "run",
            `INSERT INTO "sponsorTimes"
            ("videoID", "cid", "startTime", "endTime", "votes", "locked", "UUID", "userID", "timeSubmitted",
             "views", "category", "actionType", "service", "videoDuration", "shadowHidden", "hidden", "hashedVideoID")
            VALUES(?, '1', 1, 10, 1, 0, ?, ?, 0, 0, 'sponsor', ?, 'YouTube', 100, 0, 0, ?)`,
            [id, id, owner, action, getHash(id, 1)],
        );
    }
    const report = (id = UUID) => client.post("/api/viewedVideoSponsorTime", { UUID: id }, { validateStatus: () => true });
    const views = async (id = UUID) => (await db.prepare("get", 'SELECT "views" FROM "sponsorTimes" WHERE "UUID" = ?', [id])).views;
    const daily = () =>
        privateDB.prepare(
            "all",
            `SELECT CAST("stat_date" AS TEXT) AS "date", "service", "segment_uuid",
        "contributor_public_id", "category", "action_type", "skip_count", "saved_ms", "updated_at"
        FROM "segment_daily_stats" WHERE "segment_uuid" LIKE 'daily-view-%' ORDER BY "stat_date", "segment_uuid", "category"`,
        );

    beforeEach(async () => {
        await privateDB.prepare("run", `DELETE FROM "segment_daily_stats" WHERE "segment_uuid" LIKE 'daily-view-%'`);
        await db.prepare("run", `DELETE FROM "sponsorTimes" WHERE "UUID" LIKE 'daily-view-%'`);
        await addSegment();
        clock = sinon.stub(Date, "now").returns(receivedAt);
    });
    afterEach(() => clock?.restore());

    it("records GET/query views and a contributor/dimension snapshot", async () => {
        assert.strictEqual((await client.get("/api/viewedVideoSponsorTime", { params: { UUID } })).status, 200);
        assert.strictEqual(await views(), 1);
        assert.deepStrictEqual(await daily(), [
            {
                date: "2026-10-26",
                service: "YouTube",
                segment_uuid: UUID,
                contributor_public_id: "daily-view-owner",
                category: "sponsor",
                action_type: "skip",
                skip_count: 1,
                saved_ms: 9000,
                updated_at: receivedAt,
            },
        ]);
    });

    it("ignores reports while a segment is shadow-hidden", async () => {
        await db.prepare("run", 'UPDATE "sponsorTimes" SET "shadowHidden"=1 WHERE "UUID"=?', [UUID]);
        assert.equal((await report()).status, 200);
        assert.equal(await views(), 0);
        assert.deepEqual(await daily(), []);
    });

    it("supports POST/body and the extension's POST/query contract", async () => {
        assert.strictEqual((await report()).status, 200);
        assert.strictEqual((await client.post("/api/viewedVideoSponsorTime", {}, { params: { UUID } })).status, 200);
        assert.strictEqual(await views(), 2);
        assert.strictEqual((await daily())[0].skip_count, 2);
    });

    it("merges repeated reports into one row and advances updated_at", async () => {
        await report();
        clock.returns(receivedAt + 1000);
        await report();
        clock.returns(receivedAt - 1000);
        await report();
        const rows = await daily();
        assert.strictEqual(rows.length, 1);
        assert.strictEqual(rows[0].skip_count, 3);
        assert.strictEqual(rows[0].saved_ms, 27000);
        assert.strictEqual(rows[0].updated_at, receivedAt + 1000);
    });

    it("keeps separate segments even when their contributor is the same", async () => {
        await addSegment("daily-view-second");
        await report();
        await report("daily-view-second");
        assert.strictEqual((await daily()).length, 2);
    });

    it("splits at Beijing midnight regardless of the server's timezone", async () => {
        clock.returns(Date.parse("2026-10-26T15:59:59.999Z"));
        await report();
        clock.returns(Date.parse("2026-10-26T16:00:00.000Z"));
        await report();
        assert.deepStrictEqual(
            (await daily()).map((r: any) => [r.date, r.skip_count, r.saved_ms]),
            [
                ["2026-10-26", 1, 9000],
                ["2026-10-27", 1, 9000],
            ],
        );
        assert.strictEqual(await views(), 2);
    });

    it("keeps the HTTP receipt date when the write waits across midnight", async () => {
        clock.returns(Date.parse("2026-10-26T15:59:59.999Z"));
        // Moving the clock after receipt simulates a transaction crossing midnight.
        if (db instanceof Postgres) {
            const original = db.transaction.bind(db);
            const stub = sinon.stub(db, "transaction").callsFake((work) =>
                original((connection) => {
                    clock.returns(Date.parse("2026-10-26T16:00:01.000Z"));
                    return work(connection);
                }),
            );
            try {
                await report();
            } finally {
                stub.restore();
            }
        } else {
            const original = db.prepare.bind(db);
            const stub = sinon.stub(db, "prepare").callsFake(async (type, sql, params) => {
                const result = await original(type, sql, params);
                clock.returns(Date.parse("2026-10-26T16:00:01.000Z"));
                return result;
            });
            try {
                await report();
            } finally {
                stub.restore();
            }
        }
        assert.strictEqual((await daily())[0].date, "2026-10-26");
    });

    it("stores integer milliseconds and caps reward time per report", async () => {
        await db.prepare("run", 'UPDATE "sponsorTimes" SET "startTime" = 1, "endTime" = 1.125 WHERE "UUID" = ?', [UUID]);
        await report();
        await db.prepare("run", 'UPDATE "sponsorTimes" SET "endTime" = ? WHERE "UUID" = ?', [
            1 + config.maxRewardTimePerSegmentInSeconds + 100,
            UUID,
        ]);
        await report();
        assert.strictEqual((await daily())[0].saved_ms, 125 + config.maxRewardTimePerSegmentInSeconds * 1000);
    });

    it("does not award negative or nonfinite segment durations", async () => {
        await db.prepare("run", 'UPDATE "sponsorTimes" SET "endTime" = 0 WHERE "UUID" = ?', [UUID]);
        await report();
        await db.prepare("run", 'UPDATE "sponsorTimes" SET "endTime" = ? WHERE "UUID" = ?', [Infinity, UUID]);
        await report();
        assert.strictEqual((await daily())[0].skip_count, 2);
        assert.strictEqual((await daily())[0].saved_ms, 0);
    });

    it("adds new savings without recomputing earlier reports after a duration edit", async () => {
        await report();
        await db.prepare("run", 'UPDATE "sponsorTimes" SET "endTime" = 20 WHERE "UUID" = ?', [UUID]);
        await report();
        assert.strictEqual((await daily())[0].saved_ms, 28000);
    });

    it("preserves the category of earlier reports", async () => {
        await report();
        await db.prepare("run", `UPDATE "sponsorTimes" SET "category" = 'intro' WHERE "UUID" = ?`, [UUID]);
        await report();
        assert.deepStrictEqual(
            (await daily()).map((r: any) => [r.category, r.skip_count]),
            [
                ["intro", 1],
                ["sponsor", 1],
            ],
        );
    });

    it("keeps legacy views for mute/full/poi without recording time-saving skips", async () => {
        for (const action of ["mute", "full", "poi"]) {
            const id = `daily-view-${action}`;
            await addSegment(id, action);
            assert.strictEqual((await report(id)).status, 200);
            assert.strictEqual(await views(id), 1);
        }
        assert.deepStrictEqual(await daily(), []);
    });

    it("preserves the existing acceptance of reports for hidden/downvoted segments", async () => {
        await db.prepare("run", 'UPDATE "sponsorTimes" SET "hidden" = 1, "shadowHidden" = 0, "votes" = -2 WHERE "UUID" = ?', [UUID]);
        await report();
        assert.strictEqual(await views(), 1);
        assert.strictEqual((await daily())[0].skip_count, 1);
    });

    it("keeps historical attribution and savings after the segment is deleted", async () => {
        await report();
        await db.prepare("run", 'DELETE FROM "sponsorTimes" WHERE "UUID" = ?', [UUID]);
        assert.strictEqual((await report()).status, 200);
        const rows = await daily();
        assert.strictEqual(rows[0].contributor_public_id, "daily-view-owner");
        assert.strictEqual(rows[0].skip_count, 1);
        assert.strictEqual(rows[0].saved_ms, 9000);
    });

    it("returns 400 for missing or non-string IDs, without collecting data", async () => {
        for (const value of [undefined, "", [], {}, 123]) {
            assert.strictEqual((await client.post("/api/viewedVideoSponsorTime", { UUID: value })).status, 400);
        }
        assert.strictEqual(await views(), 0);
        assert.deepStrictEqual(await daily(), []);
    });

    it("returns 200 for an unknown ID without making up a daily row", async () => {
        assert.strictEqual((await report("daily-view-unknown")).status, 200);
        assert.strictEqual(await views(), 0);
        assert.deepStrictEqual(await daily(), []);
    });

    it("does not lose increments under concurrent reports", async () => {
        const responses = await Promise.all(Array.from({ length: 20 }, () => report()));
        assert(responses.every((r) => r.status === 200));
        assert.strictEqual(await views(), 20);
        assert.strictEqual((await daily())[0].skip_count, 20);
        assert.strictEqual((await daily())[0].saved_ms, 180000);
    });

    it("returns 500 on view write failure without collecting a daily row", async () => {
        if (db instanceof Postgres) {
            await db.prepare(
                "run",
                `CREATE FUNCTION public.fail_daily_view_update() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN RAISE EXCEPTION 'view update failed'; END $$;
                CREATE TRIGGER fail_daily_view_update BEFORE UPDATE ON public."sponsorTimes"
                FOR EACH ROW WHEN (NEW."UUID" = 'daily-view-segment') EXECUTE FUNCTION public.fail_daily_view_update()`,
            );
        } else {
            await db.prepare(
                "run",
                `CREATE TRIGGER fail_daily_view_update BEFORE UPDATE ON "sponsorTimes"
                WHEN NEW."UUID" = 'daily-view-segment' BEGIN SELECT RAISE(ABORT, 'view update failed'); END`,
            );
        }
        try {
            assert.strictEqual((await report()).status, 500);
            assert.strictEqual(await views(), 0);
            assert.deepStrictEqual(await daily(), []);
        } finally {
            await db.prepare(
                "run",
                db instanceof Postgres
                    ? 'DROP TRIGGER fail_daily_view_update ON public."sponsorTimes"; DROP FUNCTION public.fail_daily_view_update()'
                    : "DROP TRIGGER fail_daily_view_update",
            );
        }
    });

    if (db instanceof Postgres) {
        it("rolls back views if the daily INSERT fails, then recovers on the next request", async () => {
            await privateDB.prepare(
                "run",
                `CREATE FUNCTION private.fail_daily_skip() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN RAISE EXCEPTION 'daily statistics unavailable'; END $$;
                CREATE TRIGGER fail_daily_skip BEFORE INSERT OR UPDATE ON private."segment_daily_stats"
                FOR EACH ROW WHEN (NEW."segment_uuid" = 'daily-view-segment') EXECUTE FUNCTION private.fail_daily_skip()`,
            );
            try {
                assert.strictEqual((await report()).status, 500);
                assert.strictEqual(await views(), 0);
                assert.deepStrictEqual(await daily(), []);
            } finally {
                await privateDB.prepare(
                    "run",
                    'DROP TRIGGER fail_daily_skip ON private."segment_daily_stats"; DROP FUNCTION private.fail_daily_skip()',
                );
            }
            assert.strictEqual((await report()).status, 200);
            assert.strictEqual(await views(), 1);
            assert.strictEqual((await daily())[0].skip_count, 1);
        });

        it("rolls back both counters if an existing daily row cannot be updated", async () => {
            await report();
            await privateDB.prepare(
                "run",
                `CREATE FUNCTION private.fail_daily_skip_update() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN RAISE EXCEPTION 'daily update failed'; END $$;
                CREATE TRIGGER fail_daily_skip_update BEFORE UPDATE ON private."segment_daily_stats"
                FOR EACH ROW WHEN (NEW."segment_uuid" = 'daily-view-segment') EXECUTE FUNCTION private.fail_daily_skip_update()`,
            );
            try {
                assert.strictEqual((await report()).status, 500);
                assert.strictEqual(await views(), 1);
                assert.strictEqual((await daily())[0].skip_count, 1);
                assert.strictEqual((await daily())[0].saved_ms, 9000);
            } finally {
                await privateDB.prepare(
                    "run",
                    'DROP TRIGGER fail_daily_skip_update ON private."segment_daily_stats"; DROP FUNCTION private.fail_daily_skip_update()',
                );
            }
        });
    }
});
