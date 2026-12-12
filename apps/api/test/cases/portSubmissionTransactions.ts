import assert from "assert";
import sinon from "sinon";
import { db, privateDB } from "../../src/databases/databases";
import { Postgres } from "../../src/databases/Postgres";
import * as SponsorBlock from "../../src/service/api/sponsorBlockApi";
import { YouTubeAPI } from "../../src/service/api/youtubeApi";
import * as Cache from "../../src/service/segment/segmentCache";
import * as Locks from "../../src/service/redis/redisLock";
import { QueryCacher } from "../../src/utils/queryCacher";
import { Segment, VideoDuration } from "../../src/types/segments.model";
import { getHash } from "../../src/utils/HashCacheUtil";
import { client } from "../utils/httpClient";
import * as PortVotes from "../../src/routes/voteOnPortVideo";
import * as VideoInfo from "../../src/dao/videoInfo";
import { videoID, userID, insert, details, useMultiPartFixture } from "../utils/multiPartSegments";

describe("port submission failure handling", function () {
    this.timeout(10000);
    const { videoDetails } = useMultiPartFixture();
    const sandbox = sinon.createSandbox();
    const body = { bvID: videoID, cid: "1", ytbID: "port-source-test", userID, biliDuration: 100 };
    let upstream: sinon.SinonStub;
    let unlock: sinon.SinonSpy;
    const segments = [10, 30].map((start, index) => ({
        UUID: `port-source-${index}`,
        segment: [start, start + 10],
        category: "sponsor",
        actionType: "skip",
        description: "",
        videoDuration: 100,
        votes: 7,
        locked: false,
    })) as Segment[];

    const post = () => client.post("/api/portVideo", body, { validateStatus: () => true });
    const counts = async () => {
        const result: number[] = [];
        for (const adapter of [db, privateDB]) {
            for (const [table, column] of [
                ["portVideo", "bvID"],
                ["sponsorTimes", "videoID"],
            ]) {
                const row = await adapter.prepare("get", `SELECT count(*) AS count FROM "${table}" WHERE "${column}" = ? AND "cid" = '1'`, [
                    videoID,
                ]);
                result.push(row.count);
            }
        }
        return result;
    };
    beforeEach(async () => {
        await privateDB.prepare("run", `DELETE FROM "portVideo" WHERE "bvID" = ?`, [videoID]);
        await db.prepare("run", `DELETE FROM "vipUsers" WHERE "userID" = ?`, [getHash(userID)]);
        await insert("port-other-page", "2", 200, 1);
        upstream = sandbox.stub(SponsorBlock, "getYoutubeSegments").resolves(segments);
        sandbox.stub(YouTubeAPI, "getYoutubeVideoDuration").resolves(100 as VideoDuration);
        unlock = sinon.spy();
        sandbox.stub(Locks, "acquireLock").resolves({ status: true, unlock });
    });
    afterEach(async () => {
        sandbox.restore();
        await db.prepare("run", `DELETE FROM "vipUsers" WHERE "userID" = ?`, [getHash(userID)]);
        await privateDB.prepare("run", `DELETE FROM "portVideo" WHERE "bvID" = ?`, [videoID]);
    });

    for (const value of [null, { error: "upstream unavailable" }]) {
        it(`rejects upstream ${value === null ? "failure" : "non-array data"} before saving a binding`, async () => {
            upstream.resolves(value);
            const cache = sandbox.spy(QueryCacher, "clearPortVideoCache");
            const response = await post();
            assert.strictEqual(response.status, 502);
            assert.deepStrictEqual(await counts(), [0, 0, 0, 0]);
            sinon.assert.notCalled(cache);
            sinon.assert.calledOnce(unlock);
        });
    }

    it("allows a legitimate empty upstream list to create only the binding", async () => {
        upstream.resolves([]);
        assert.strictEqual((await post()).status, 200);
        assert.deepStrictEqual(await counts(), [1, 0, 1, 0]);
        sinon.assert.calledOnce(unlock);
    });

    it("allows retrying after upstream recovery without retaining the failed request", async () => {
        upstream.resolves(null);
        assert.strictEqual((await post()).status, 502);
        assert.deepStrictEqual(await counts(), [0, 0, 0, 0]);
        upstream.resolves(segments);
        assert.strictEqual((await post()).status, 200);
        assert.deepStrictEqual(await counts(), [1, 2, 1, 2]);
    });

    it("does not bind an empty segment list when the upstream duration is unavailable", async () => {
        upstream.resolves([]);
        (YouTubeAPI.getYoutubeVideoDuration as sinon.SinonStub).resolves(0);
        assert.strictEqual((await post()).status, 502);
        assert.deepStrictEqual(await counts(), [0, 0, 0, 0]);
    });

    for (const [duration, expected] of [
        [101.999, 200],
        [102, 400],
        [98, 400],
    ]) {
        it(`preserves the strict two-second duration boundary for ${duration}`, async () => {
            const response = await client.post("/api/portVideo", { ...body, biliDuration: duration }, { validateStatus: () => true });
            assert.strictEqual(response.status, expected);
            assert.deepStrictEqual(await counts(), expected === 200 ? [1, 2, 1, 2] : [0, 0, 0, 0]);
            if (expected === 200) {
                const row = await db.prepare("get", `SELECT "videoDuration" FROM "sponsorTimes" WHERE "videoID" = ? AND "cid" = '1'`, [
                    videoID,
                ]);
                assert.strictEqual(row.videoDuration, duration);
            }
        });
    }

    it("resolves an omitted CID only when the video has one page", async () => {
        videoDetails()
            .withArgs(videoID)
            .resolves(details([100]));
        const response = await client.post("/api/portVideo", { ...body, cid: undefined });
        assert.strictEqual(response.status, 200);
        assert.strictEqual(response.data.cid, "1");
        assert.deepStrictEqual(await counts(), [1, 2, 1, 2]);
    });

    it("rejects an omitted CID for a multipart video without writing", async () => {
        const response = await client.post("/api/portVideo", { ...body, cid: undefined });
        assert.strictEqual(response.status, 400);
        assert.deepStrictEqual(await counts(), [0, 0, 0, 0]);
    });

    it("normalizes numeric CID input and preserves separate bindings on different pages", async () => {
        assert.strictEqual((await client.post("/api/portVideo", { ...body, cid: 1 })).status, 200);
        upstream.resolves(segments.map((segment) => ({ ...segment, videoDuration: 200 })));
        const second = await client.post("/api/portVideo", { ...body, cid: 2, biliDuration: 200 });
        assert.strictEqual(second.status, 200);
        assert.strictEqual(second.data.cid, "2");
        const rows = await db.prepare("all", `SELECT "cid" FROM "portVideo" WHERE "bvID" = ? ORDER BY "cid"`, [videoID]);
        assert.deepStrictEqual(rows, [{ cid: "1" }, { cid: "2" }]);
        assert.deepStrictEqual(await counts(), [1, 2, 1, 2]);
    });

    it("keeps exact duplicate submissions as votes without importing another batch", async () => {
        const first = await post();
        const vote = sandbox.stub(PortVotes, "vote").resolves({ status: 200 });
        const second = await post();
        assert.strictEqual(second.status, 200);
        // The duplicate response historically returns the stored numeric locked value.
        assert.deepStrictEqual(second.data, { ...first.data, locked: Number(first.data.locked) });
        assert.deepStrictEqual(await counts(), [1, 2, 1, 2]);
        sinon.assert.calledOnce(vote);
    });

    it("rejects upstream failure before an exact duplicate can trigger a vote", async () => {
        await post();
        const vote = sandbox.spy(PortVotes, "vote");
        upstream.resolves(null);
        assert.strictEqual((await post()).status, 502);
        assert.deepStrictEqual(await counts(), [1, 2, 1, 2]);
        sinon.assert.notCalled(vote);
    });

    it("rejects a hidden duplicate binding instead of resurrecting it", async () => {
        await post();
        await db.prepare("run", `UPDATE "portVideo" SET "hidden" = 1 WHERE "bvID" = ?`, [videoID]);
        const vote = sandbox.spy(PortVotes, "vote");
        assert.strictEqual((await post()).status, 409);
        assert.deepStrictEqual(await counts(), [1, 2, 1, 2]);
        sinon.assert.notCalled(vote);
    });

    it("rejects a conflicting active binding on the same page", async () => {
        await post();
        const response = await client.post("/api/portVideo", { ...body, ytbID: "different-source" });
        assert.strictEqual(response.status, 409);
        assert.deepStrictEqual(await counts(), [1, 2, 1, 2]);
    });

    it("prepares the entire batch before creating a binding for malformed upstream items", async () => {
        upstream.resolves([segments[0], { ...segments[1], segment: null }]);
        assert.strictEqual((await post()).status, 500);
        assert.deepStrictEqual(await counts(), [0, 0, 0, 0]);
        sinon.assert.calledOnce(unlock);
    });

    it("does not leave a binding when video metadata persistence fails", async () => {
        sandbox.stub(VideoInfo, "saveVideoInfo").rejects(new Error("metadata unavailable"));
        assert.strictEqual((await post()).status, 500);
        assert.deepStrictEqual(await counts(), [0, 0, 0, 0]);
        sinon.assert.calledOnce(unlock);
    });

    for (const vip of [false, true]) {
        it(`commits binding and segments with the original defaults, VIP=${vip}`, async () => {
            if (vip) await db.prepare("run", `INSERT INTO "vipUsers" ("userID") VALUES (?)`, [getHash(userID)]);
            const response = await post();
            assert.strictEqual(response.status, 200);
            assert.deepStrictEqual(await counts(), [1, 2, 1, 2]);
            const rows = await db.prepare(
                "all",
                `SELECT "cid", "votes", "locked", "videoDuration", "portUUID" FROM "sponsorTimes" WHERE "videoID" = ? AND "cid" = '1'`,
                [videoID],
            );
            for (const row of rows)
                assert.deepStrictEqual(row, { cid: "1", votes: 0, locked: Number(vip), videoDuration: 100, portUUID: response.data.UUID });
            const other = await db.prepare("get", `SELECT "hidden", "videoDuration" FROM "sponsorTimes" WHERE "UUID" = 'port-other-page'`);
            assert.deepStrictEqual(other, { hidden: 0, videoDuration: 200 });
        });
    }

    it("keeps the successful result when cache invalidation fails after commit", async () => {
        let visible: number[];
        sandbox.stub(Cache, "invalidateSegmentCaches").callsFake(async () => {
            visible = await counts();
            throw new Error("cache unavailable after commit");
        });
        assert.strictEqual((await post()).status, 200);
        assert.deepStrictEqual(visible, [1, 2, 1, 2]);
    });

    (db instanceof Postgres ? describe : describe.skip)("PostgreSQL rollback", () => {
        const targets = [
            ["public", "portVideo", "bvID"],
            ["private", "portVideo", "bvID"],
            ["public", "sponsorTimes", "videoID"],
            ["private", "sponsorTimes", "videoID"],
        ];
        async function removeFailure() {
            for (const [schema, table] of targets) {
                await db.prepare("run", `DROP TRIGGER IF EXISTS bsb_test_port_failure ON ${schema}."${table}"`);
            }
            await db.prepare("run", "DROP FUNCTION IF EXISTS public.bsb_test_port_failure()");
        }
        afterEach(removeFailure);

        it("rolls back when duplicate upstream UUIDs violate the segment key", async () => {
            upstream.resolves([segments[0], segments[0]]);
            assert.strictEqual((await post()).status, 500);
            assert.deepStrictEqual(await counts(), [0, 0, 0, 0]);
        });

        it("rolls back all writes if a deferred constraint fails at COMMIT", async () => {
            await db.prepare(
                "run",
                `CREATE FUNCTION public.bsb_test_port_failure() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN RAISE EXCEPTION 'deferred port failure'; END $$`,
            );
            await db.prepare(
                "run",
                `CREATE CONSTRAINT TRIGGER bsb_test_port_failure
                AFTER INSERT ON private."portVideo" DEFERRABLE INITIALLY DEFERRED
                FOR EACH ROW EXECUTE FUNCTION public.bsb_test_port_failure()`,
            );
            const cache = sandbox.spy(QueryCacher, "clearPortVideoCache");
            assert.strictEqual((await post()).status, 500);
            assert.deepStrictEqual(await counts(), [0, 0, 0, 0]);
            sinon.assert.notCalled(cache);
            await removeFailure();
            assert.strictEqual((await post()).status, 200);
            assert.deepStrictEqual(await counts(), [1, 2, 1, 2]);
        });

        for (const [schema, table, column] of targets) {
            it(`rolls back all four groups when ${schema}.${table} insert fails, then permits a retry`, async () => {
                // Execute real SQL, failing after an insert rather than mocking the transaction.
                await db.prepare(
                    "run",
                    `CREATE FUNCTION public.bsb_test_port_failure() RETURNS trigger LANGUAGE plpgsql AS $$
                    BEGIN
                        IF NEW."${column}" = '${videoID}' AND NEW."cid" = '1' THEN
                            RAISE EXCEPTION 'injected port insert failure';
                        END IF;
                        RETURN NEW;
                    END $$`,
                );
                await db.prepare(
                    "run",
                    `CREATE TRIGGER bsb_test_port_failure AFTER INSERT ON ${schema}."${table}"
                    FOR EACH ROW EXECUTE FUNCTION public.bsb_test_port_failure()`,
                );
                const portCache = sandbox.spy(QueryCacher, "clearPortVideoCache");
                const segmentCache = sandbox.spy(Cache, "invalidateSegmentCaches");
                assert.strictEqual((await post()).status, 500);
                assert.deepStrictEqual(await counts(), [0, 0, 0, 0]);
                sinon.assert.notCalled(portCache);
                sinon.assert.notCalled(segmentCache);
                sinon.assert.calledOnce(unlock);

                await removeFailure();
                assert.strictEqual((await post()).status, 200);
                assert.deepStrictEqual(await counts(), [1, 2, 1, 2]);
                sinon.assert.calledOnce(portCache);
                sinon.assert.calledOnce(segmentCache);
                sinon.assert.calledTwice(unlock);
            });
        }
    });
});
