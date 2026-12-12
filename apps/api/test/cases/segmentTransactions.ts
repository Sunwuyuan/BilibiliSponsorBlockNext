import assert from "assert";
import sinon from "sinon";
import { db, privateDB } from "../../src/databases/databases";
import { Postgres } from "../../src/databases/Postgres";
import * as Votes from "../../src/dao/voteRepository";
import * as Submissions from "../../src/dao/submissionRepository";
import * as Cache from "../../src/service/segment/segmentCache";
import * as Locks from "../../src/service/redis/redisLock";
import { voteSegment } from "../../src/service/vote/voteService";
import { submitSegments } from "../../src/service/segment/segmentSubmission";
import { SubmissionInput } from "../../src/service/segment/submitSegmentInput";
import { Category, SegmentUUID } from "../../src/types/segments.model";
import { UserID } from "../../src/types/user.model";
import { getHash } from "../../src/utils/HashCacheUtil";
import { videoID, userID, ip, service, insert, useMultiPartFixture } from "../utils/multiPartSegments";

(db instanceof Postgres ? describe : describe.skip)("segment transactions on PostgreSQL", function () {
    this.timeout(10000);
    const UUID = "transaction-page-1" as SegmentUUID;
    const otherUUID = "transaction-page-2";
    const voters = [userID, "transaction-voter-2", "transaction-voter-3"] as UserID[];
    const sandbox = sinon.createSandbox();
    useMultiPartFixture();

    async function cleanupVotes() {
        for (const adapter of [db, privateDB]) {
            await adapter.prepare("run", `DELETE FROM "categoryVotes" WHERE "UUID" = ?`, [UUID]);
        }
        await privateDB.prepare("run", `DELETE FROM "votes" WHERE "UUID" = ?`, [UUID]);
        for (const voter of voters) {
            await db.prepare("run", `DELETE FROM "vipUsers" WHERE "userID" = ?`, [getHash(voter)]);
        }
    }

    beforeEach(async () => {
        await cleanupVotes();
        await insert(UUID, "1", 90, 1, getHash("transaction-submitter" as UserID));
        await insert(otherUUID, "2", 200, 2);
        for (const voter of voters) {
            await db.prepare("run", `INSERT INTO "vipUsers" ("userID") VALUES (?)`, [getHash(voter)]);
        }
        // Database correctness must survive a lost/expired Redis lock.
        sandbox.stub(Locks, "acquireLock").resolves({ status: true, unlock: () => undefined });
    });
    afterEach(async () => {
        sandbox.restore();
        await cleanupVotes();
    });

    const vote = (voter = userID) => voteSegment(ip, UUID, voter, 1);
    const categoryVote = (voter = userID) => voteSegment(ip, UUID, voter, undefined, "intro" as Category);
    const segment = () =>
        db.prepare("get", `SELECT "votes", "locked", "category", "videoDuration" FROM "sponsorTimes" WHERE "UUID" = ?`, [UUID]);
    const privateVotes = () => privateDB.prepare("all", `SELECT "type" FROM "votes" WHERE "UUID" = ?`, [UUID]);
    const batch = (): SubmissionInput =>
        ({
            videoID,
            cid: "1",
            userID,
            service,
            videoDuration: 100,
            userAgent: "transaction-test",
            segments: [
                { segment: ["30", "40"], category: "sponsor", actionType: "skip", description: "" },
                { segment: ["50", "60"], category: "sponsor", actionType: "skip", description: "" },
            ],
        }) as SubmissionInput;

    it("rolls back the private vote and public score on SQL failure, then retries exactly once", async () => {
        const original = Votes.incrementSegmentVotes;
        const failure = sandbox.stub(Votes, "incrementSegmentVotes").callsFake(async (...args) => {
            await original(...args);
            await args[2].prepare("run", "SELECT 1 / 0");
        });
        const cache = sandbox.stub(Cache, "invalidateSegmentCaches").resolves();
        assert.strictEqual((await vote()).status, 500);
        assert.deepStrictEqual(await privateVotes(), []);
        assert.strictEqual((await segment()).votes, 0);
        assert.strictEqual(cache.callCount, 0);

        failure.restore();
        assert.deepStrictEqual(await vote(), { status: 200 });
        assert.strictEqual((await segment()).votes, 1);
        assert.deepStrictEqual(await privateVotes(), [{ type: 1 }]);
        assert.deepStrictEqual(await vote(), { status: 200 });
        assert.strictEqual((await segment()).votes, 1);
    });

    it("rolls back VIP approval and duration with the vote, without touching another CID", async () => {
        const original = Votes.approveSegment;
        const failure = sandbox.stub(Votes, "approveSegment").callsFake(async (...args) => {
            await original(...args);
            await args[1].prepare("run", "SELECT 1 / 0");
        });
        assert.strictEqual((await vote()).status, 500);
        assert.deepStrictEqual(await segment(), { votes: 0, locked: 0, category: "sponsor", videoDuration: 90 });
        assert.deepStrictEqual(await privateVotes(), []);
        failure.restore();
        assert.strictEqual((await vote()).status, 200);
        assert.deepStrictEqual(await segment(), { votes: 1, locked: 1, category: "sponsor", videoDuration: 100 });
        const other = await db.prepare("get", `SELECT "votes", "locked", "videoDuration" FROM "sponsorTimes" WHERE "UUID" = ?`, [
            otherUUID,
        ]);
        assert.deepStrictEqual(other, { votes: 0, locked: 0, videoDuration: 200 });
    });

    it("rolls back category totals, private votes, submitter baseline and segment category together", async () => {
        const original = Votes.updateSegmentCategory;
        const failure = sandbox.stub(Votes, "updateSegmentCategory").callsFake(async (...args) => {
            await original(...args);
            await args[2].prepare("run", "SELECT 1 / 0");
        });
        const cache = sandbox.stub(Cache, "invalidateSegmentCaches").resolves();
        assert.strictEqual((await categoryVote()).status, 500);
        assert.strictEqual((await segment()).category, "sponsor");
        for (const adapter of [db, privateDB]) {
            assert.deepStrictEqual(await adapter.prepare("all", `SELECT * FROM "categoryVotes" WHERE "UUID" = ?`, [UUID]), []);
        }
        assert.strictEqual(cache.callCount, 0);
        failure.restore();
        assert.strictEqual((await categoryVote()).status, 200);
        assert.strictEqual((await segment()).category, "intro");
        const totals = await db.prepare("all", `SELECT "category", "votes" FROM "categoryVotes" WHERE "UUID" = ? ORDER BY "category"`, [
            UUID,
        ]);
        assert.deepStrictEqual(totals, [
            { category: "intro", votes: 500 },
            { category: "sponsor", votes: 1 },
        ]);
        const details = await privateDB.prepare("all", `SELECT "category" FROM "categoryVotes" WHERE "UUID" = ? ORDER BY "category"`, [
            UUID,
        ]);
        assert.deepStrictEqual(details, [{ category: "intro" }, { category: "sponsor" }]);
    });

    it("waits for the segment row lock and rereads the same user's committed vote", async () => {
        let release: () => void;
        let entered: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const started = new Promise<void>((resolve) => {
            entered = resolve;
        });
        const original = Votes.findExistingVote;
        let reads = 0;
        sandbox.stub(Votes, "findExistingVote").callsFake(async (...args) => {
            const previous = await original(...args);
            if (++reads === 1) {
                entered();
                await gate;
            }
            return previous;
        });
        const first = vote();
        let second: ReturnType<typeof vote>;
        try {
            await started;
            second = vote();
            let waiting = false;
            for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
                const row = await db.prepare(
                    "get",
                    `SELECT count(*)::int AS count FROM pg_stat_activity
                    WHERE datname = current_database() AND wait_event_type = 'Lock'
                    AND query LIKE 'SELECT * FROM public."sponsorTimes"%FOR UPDATE'`,
                );
                waiting = row.count > 0;
                if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10));
            }
            assert.ok(waiting, "the second vote should wait on PostgreSQL, even without a Redis lock");
            assert.strictEqual(reads, 1);
        } finally {
            release();
            await Promise.all([first, second]);
        }
        assert.strictEqual((await first).status, 200);
        assert.strictEqual((await second).status, 200);
        assert.strictEqual((await segment()).votes, 1);
        assert.deepStrictEqual(await privateVotes(), [{ type: 1 }]);
    });

    it("preserves different voters' increments and deduplicates concurrent category votes", async () => {
        const results = await Promise.all(voters.map((voter) => vote(voter)));
        assert.ok(results.every((result) => result.status === 200));
        assert.strictEqual((await segment()).votes, voters.length);
        assert.strictEqual((await privateVotes()).length, voters.length);
        const categories = await Promise.all([...voters, ...voters].map((voter) => categoryVote(voter)));
        assert.ok(categories.every((result) => result.status === 200));
        const total = await db.prepare("get", `SELECT "votes" FROM "categoryVotes" WHERE "UUID" = ? AND "category" = 'intro'`, [UUID]);
        assert.strictEqual(total.votes, 500 * voters.length);
        const details = await privateDB.prepare("all", `SELECT "userID" FROM "categoryVotes" WHERE "UUID" = ? AND "category" = 'intro'`, [
            UUID,
        ]);
        assert.strictEqual(details.length, voters.length);
    });

    it("invalidates caches after commit and reports success if cache invalidation fails", async () => {
        let visibleVotes: unknown;
        let visibleScore: number;
        sandbox.stub(Cache, "invalidateSegmentCaches").callsFake(async () => {
            visibleVotes = await privateVotes();
            visibleScore = (await segment()).votes;
            throw new Error("cache unavailable after commit");
        });
        assert.deepStrictEqual(await vote(), { status: 200 });
        assert.deepStrictEqual(visibleVotes, [{ type: 1 }]);
        assert.strictEqual(visibleScore, 1);
    });

    it("rolls back an entire submission batch when the second private insert fails", async () => {
        // Keep duration housekeeping out of this failure injection.
        await db.prepare("run", `UPDATE "sponsorTimes" SET "videoDuration" = 100 WHERE "UUID" = ?`, [UUID]);
        const original = Submissions.insertPrivateSubmission;
        let inserts = 0;
        const failure = sandbox.stub(Submissions, "insertPrivateSubmission").callsFake(async (...args) => {
            await original(...args);
            if (++inserts === 2) await args[5].prepare("run", "SELECT 1 / 0");
        });
        const cache = sandbox.stub(Cache, "invalidateSegmentCaches").resolves();
        assert.strictEqual((await submitSegments(batch(), ip)).status, 500);
        assert.strictEqual(inserts, 2);
        const rows = await db.prepare("all", `SELECT "UUID" FROM "sponsorTimes" WHERE "videoID" = ? ORDER BY "cid"`, [videoID]);
        assert.deepStrictEqual(rows, [{ UUID }, { UUID: otherUUID }]);
        assert.deepStrictEqual(await privateDB.prepare("all", `SELECT * FROM "sponsorTimes" WHERE "videoID" = ?`, [videoID]), []);
        assert.strictEqual(cache.callCount, 0);

        failure.restore();
        const result = await submitSegments(batch(), ip);
        assert.strictEqual(result.status, 200);
        assert.strictEqual((result.json as unknown[]).length, 2);
        assert.strictEqual(
            (await db.prepare("get", `SELECT count(*)::int AS count FROM "sponsorTimes" WHERE "videoID" = ? AND "cid" = '1'`, [videoID]))
                .count,
            3,
        );
        assert.strictEqual(
            (
                await privateDB.prepare("get", `SELECT count(*)::int AS count FROM "sponsorTimes" WHERE "videoID" = ? AND "cid" = '1'`, [
                    videoID,
                ])
            ).count,
            2,
        );
        assert.strictEqual(cache.callCount, 1);
    });

    it("keeps a committed submission successful when cache invalidation fails", async () => {
        await db.prepare("run", `UPDATE "sponsorTimes" SET "videoDuration" = 100 WHERE "UUID" = ?`, [UUID]);
        let publicCount: number;
        let privateCount: number;
        sandbox.stub(Cache, "invalidateSegmentCaches").callsFake(async () => {
            publicCount = (
                await db.prepare("get", `SELECT count(*)::int AS count FROM "sponsorTimes" WHERE "videoID" = ? AND "cid" = '1'`, [videoID])
            ).count;
            privateCount = (
                await privateDB.prepare("get", `SELECT count(*)::int AS count FROM "sponsorTimes" WHERE "videoID" = ? AND "cid" = '1'`, [
                    videoID,
                ])
            ).count;
            throw new Error("cache unavailable after commit");
        });
        assert.strictEqual((await submitSegments(batch(), ip)).status, 200);
        assert.strictEqual(publicCount, 3);
        assert.strictEqual(privateCount, 2);
    });
});
