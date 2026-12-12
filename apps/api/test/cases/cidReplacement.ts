import { syntheticCidPreview } from "../utils/cidPreview";
import assert from "assert";
import { promises as fs } from "fs";
import os from "os";
import path from "path";
import sinon, { SinonSandbox, SinonStub } from "sinon";
import { config } from "../../src/config";
import { db, privateDB } from "../../src/databases/databases";
import { acquireCidWorker, CID_WORKER_KEY, previewKey, resultKey } from "../../src/service/cid/cidCache";
import { getCidDiskCache } from "../../src/service/cid/cidDiskCache";
import { supportsCidMigrationStorage } from "../../src/databases/atomicBatch";
import { Postgres } from "../../src/databases/Postgres";
import redis from "../../src/service/redis/redis";
import { BilibiliPreviewClient, PreviewUnavailable } from "../../src/service/cid/bilibiliPreview";
import { compareCidPreviews } from "../../src/service/cid/previewComparison";
import { PreviewFingerprint } from "../../src/types/cidReplacement.model";
import { ActionType, Category, IPAddress, Service, VideoID, VideoIDHash } from "../../src/types/segments.model";
import { getHash } from "../../src/utils/HashCacheUtil";
import { invalidateSegmentCaches } from "../../src/service/segment/segmentCache";
import { querySegmentsByHash } from "../../src/service/segment/segmentQuery";
import { queryVideoLabelsByVideoID, queryVideoLabelsByHash } from "../../src/service/segment/videoLabels";
import { client as httpClient } from "../utils/httpClient";
import * as vipService from "../../src/service/VIPUserService";
import { QueryCacher } from "../../src/utils/queryCacher";

function preview(seed = 0): PreviewFingerprint {
    return syntheticCidPreview({ seed, duration: 300 });
}

function equivalent(source = preview()): PreviewFingerprint {
    return { ...structuredClone(source), imageUrls: ["https://i0.hdslb.com/new.jpg"] };
}

describe("CID preview comparison", () => {
    it("accepts recompression noise and an isolated edit outside skip intervals", () => {
        const old = preview(),
            next = equivalent(old);
        next.frames.forEach((f) => {
            f.pixels = Buffer.from(Buffer.from(f.pixels, "base64").map((x) => Math.min(255, x + 2))).toString("base64");
        });
        next.frames[1] = preview(2).frames[1];
        assert.strictEqual(compareCidPreviews(old, next, [{ startTime: 100, endTime: 110 }]).status, "accepted");
    });

    it("rejects an observed change inside or immediately beside an inherited interval", () => {
        const old = preview(),
            next = equivalent(old);
        next.frames[20] = preview(2).frames[20];
        for (const segment of [
            { startTime: 100, endTime: 110 },
            { startTime: 102, endTime: 103 },
        ]) {
            assert.notStrictEqual(compareCidPreviews(old, next, [segment]).status, "accepted");
        }
    });

    it("rejects unrelated same-duration content and a same-duration reordered timeline", () => {
        assert.strictEqual(compareCidPreviews(preview(), preview(1)).status, "rejected");
        const next = equivalent();
        next.frames = next.frames.map((f, i, all) => ({ ...f, pixels: all[(i + 10) % all.length].pixels }));
        assert.strictEqual(compareCidPreviews(preview(), next).status, "rejected");
    });

    it("rejects a fixed offset even if most timestamps overlap", () => {
        const next = equivalent();
        next.frames = next.frames.slice(0, -1).map((f) => ({ ...f, time: f.time + 5 }));
        assert.strictEqual(compareCidPreviews(preview(), next).status, "rejected");
    });

    it("does not let a long local edit pass the overall match fraction", () => {
        const old = syntheticCidPreview({ duration: 900 }),
            next = equivalent(old);
        for (let i = 30; i < 38; i++) next.frames[i].pixels = preview(4).frames[i].pixels;
        const result = compareCidPreviews(old, next);
        assert.ok(result.evidence.matchRatio > 0.9);
        assert.strictEqual(result.status, "rejected");
    });

    it("requires diverse content rather than a static picture or black screen", () => {
        for (const pixels of [preview().frames[0].pixels, Buffer.alloc(432).toString("base64")]) {
            const old = preview();
            old.frames.forEach((f) => (f.pixels = pixels));
            assert.strictEqual(compareCidPreviews(old, equivalent(old)).status, "inconclusive");
        }
    });

    it("requires full-video evidence but tolerates one-second sampling label differences", () => {
        const old = preview(),
            next = equivalent(old);
        old.frames = old.frames.slice(0, 30);
        next.frames = next.frames.slice(0, 30);
        assert.strictEqual(compareCidPreviews(old, next).reason, "insufficient_visual_coverage");
        const shifted = equivalent();
        shifted.frames.forEach((f) => f.time++);
        assert.strictEqual(compareCidPreviews(preview(), shifted).status, "accepted");
    });

    it("does not compare a CID to a reused preview URL or accept invalid fingerprints", () => {
        const old = preview();
        assert.strictEqual(compareCidPreviews(old, old).reason, "shared_preview_source");
        const next = equivalent(old);
        next.frames[0].pixels = "AA==";
        assert.strictEqual(compareCidPreviews(old, next).reason, "insufficient_previews");
    });

    it("tolerates more scattered changes outside submitted regions", () => {
        const old = preview(),
            next = equivalent(old),
            different = preview(7);
        for (const i of [4, 14, 34, 44, 54]) next.frames[i] = different.frames[i];
        const result = compareCidPreviews(old, next, [{ startTime: 100, endTime: 110 }]);
        assert.strictEqual(result.status, "accepted");
        assert.ok(result.evidence.matchRatio < 0.95 && result.evidence.matchRatio >= 0.9);
        assert.strictEqual(result.evidence.protectedMatchedSamples, result.evidence.protectedSamples);
    });

    it("tolerates small brightness changes inside and around submitted regions", () => {
        const old = preview();
        for (const i of [1, 19, 20, 23]) {
            const next = equivalent(old);
            next.frames[i].pixels = Buffer.from(Buffer.from(next.frames[i].pixels, "base64").map((x) => Math.min(255, x + 6))).toString(
                "base64",
            );
            const result = compareCidPreviews(old, next, [{ startTime: 100, endTime: 110 }]);
            assert.strictEqual(result.evidence.matchRatio, 1);
            assert.strictEqual(result.status, "accepted");
            assert.ok(result.evidence.regions.every((r) => r.boundaryMatched));
        }
    });

    it("does not treat matching neighbours as proof of an unsampled short segment", () => {
        const result = compareCidPreviews(preview(), equivalent(), [{ startTime: 102, endTime: 103 }]);
        assert.strictEqual(result.status, "inconclusive");
        assert.strictEqual(result.reason, "insufficient_segment_coverage");
    });

    it("requires denser coverage around submitted regions than in the rest of the video", () => {
        const old = preview();
        old.frames = old.frames.slice(0, 25).map((f, i) => ({ ...f, time: i * 12 }));
        const result = compareCidPreviews(old, equivalent(old), [{ startTime: 100, endTime: 110 }]);
        assert.strictEqual(result.reason, "insufficient_segment_coverage");
        assert.strictEqual(compareCidPreviews(old, equivalent(old)).status, "accepted");
    });

    it("still rejects unrelated videos even if their submitted region matches", () => {
        const old = preview(),
            next = preview(8);
        for (let i = 19; i <= 23; i++) next.frames[i] = old.frames[i];
        assert.strictEqual(compareCidPreviews(old, next, [{ startTime: 100, endTime: 110 }]).status, "rejected");
    });
});

(supportsCidMigrationStorage() ? describe : describe.skip)("CID replacement atomic migration", function () {
    this.timeout(15000);
    const videoID = "BV1xx411c7mD" as VideoID;
    const oldCid = "1001001",
        newCid = "1001002";
    const prefix = getHash(videoID, 1).slice(0, 4) as VideoIDHash;
    const report = { videoID, oldCid, newCid };
    const privateUserID = "cid-migration-test-private-vip";
    const client = httpClient.create({ headers: { Authorization: `Bearer ${privateUserID}` } });
    const ip = "127.0.0.1" as IPAddress;
    const spec = {
        service: Service.YouTube,
        categories: ["sponsor", "selfpromo"] as Category[],
        actionTypes: [ActionType.Skip, ActionType.Full],
    };
    let sandbox: SinonSandbox, details: SinonStub, fingerprint: SinonStub;
    let originalMode: typeof config.mode, originalEnabled: boolean, originalRedis: boolean;
    let originalDirectory: string;
    const metadata = (cid = newCid) => ({
        videoId: videoID,
        authorId: "1",
        authorName: "test",
        title: "test",
        published: 1,
        page: [{ cid, page: 1, duration: 300, part: "test" }],
    });

    async function insert(cid: string, UUID: string, votes = 0) {
        await db.prepare(
            "run",
            `INSERT INTO "sponsorTimes"
            ("videoID", "cid", "startTime", "endTime", "votes", "locked", "UUID", "userID", "timeSubmitted", "views",
            "category", "actionType", "service", "videoDuration", "hidden", "reputation", "shadowHidden", "hashedVideoID", "description")
            VALUES (?, ?, 100, 110, ?, 0, ?, 'cid-test-user', 111, 5, 'sponsor', 'skip', 'YouTube', 300, 0, 1, 0, ?, '')`,
            [videoID, cid, votes, UUID, getHash(videoID, 1)],
        );
    }
    async function logs() {
        return await db.prepare("all", `SELECT * FROM "cidMigrationLog" WHERE "videoID" = ?`, [videoID]);
    }
    async function privateRows() {
        return await privateDB.prepare("all", `SELECT "cid", "hashedIP" FROM "sponsorTimes" WHERE "videoID" = ? ORDER BY "cid"`, [videoID]);
    }
    async function clear() {
        await db.prepare("run", `DELETE FROM "vipUsers" WHERE "userID" = ?`, [getHash(privateUserID)]);
        if (db instanceof Postgres) {
            await db.prepare("run", `DROP TRIGGER IF EXISTS cid_migration_fail ON "cidMigrationLog"`);
            await db.prepare("run", `DROP FUNCTION IF EXISTS cid_migration_fail()`);
        } else await db.prepare("run", `DROP TRIGGER IF EXISTS cid_migration_fail`);
        for (const table of ["sponsorTimes", "videoInfo", "cidMigrationLog"]) {
            await db.prepare("run", `DELETE FROM "${table}" WHERE "videoID" = ?`, [videoID]);
        }
        await privateDB.prepare("run", `DELETE FROM "sponsorTimes" WHERE "videoID" = ?`, [videoID]);
        await redis.delPattern("cidMigration.*");
        await fs.rm(config.cidReplacement.cacheDirectory, { recursive: true, force: true });
        await invalidateSegmentCaches({ videoID });
    }
    beforeEach(async () => {
        originalMode = config.mode;
        originalEnabled = config.cidReplacement.enabled;
        originalRedis = config.redis.enabled;
        originalDirectory = config.cidReplacement.cacheDirectory;
        config.cidReplacement.cacheDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "bsb-cid-migration-test-"));
        config.cidReplacement.enabled = true;
        sandbox = sinon.createSandbox();
        details = sandbox.stub(BilibiliPreviewClient.prototype, "getVideoPages").resolves(metadata());
        fingerprint = sandbox.stub(BilibiliPreviewClient.prototype, "getFingerprint");
        fingerprint.withArgs(videoID, oldCid).resolves(preview());
        fingerprint.withArgs(videoID, newCid).resolves(equivalent());
        await clear();
        await db.prepare("run", `INSERT INTO "vipUsers" ("userID") VALUES (?)`, [getHash(privateUserID)]);
        await db.prepare(
            "run",
            `INSERT INTO "videoInfo" ("videoID", "cid", "channelID", "title", "part", "partTitile", "published")
            VALUES (?, ?, '1', 'test', 1, 'test', 1)`,
            [videoID, oldCid],
        );
        await insert(oldCid, "cid-old", 10);
        await insert(newCid, "cid-new");
        await privateDB.prepare(
            "run",
            `INSERT INTO "sponsorTimes" ("videoID", "cid", "hashedIP", "timeSubmitted", "service")
            VALUES (?, ?, ?, 111, 'YouTube')`,
            [videoID, oldCid, getHash(ip + config.globalSalt)],
        );
    });
    afterEach(async () => {
        config.mode = originalMode;
        config.cidReplacement.enabled = originalEnabled;
        config.redis.enabled = originalRedis;
        sandbox.restore();
        await clear();
        getCidDiskCache().close();
        config.cidReplacement.cacheDirectory = originalDirectory;
    });

    it("rejects missing, malformed, non-VIP and public-hash credentials before validation", async () => {
        for (const userID of [undefined, "", " ", [], {}, 42, "x".repeat(257), "ordinary-user", getHash(privateUserID)]) {
            const response = await httpClient.post("/api/cidReplacement", { ...report, userID });
            assert.strictEqual(response.status, 403);
            assert.strictEqual(response.headers["cache-control"], "no-store");
        }
        for (const Authorization of [undefined, "Bearer ordinary-user", `Bearer ${getHash(privateUserID)}`, "Basic abc", "Bearer"]) {
            for (const method of ["get", "head"] as const) {
                assert.strictEqual(
                    (await httpClient[method]("/api/cidReplacement", { params: report, headers: { Authorization } })).status,
                    403,
                );
            }
        }
        assert.strictEqual((await httpClient.post("/api/cidReplacement", {})).status, 403);
        assert.strictEqual(details.callCount, 0);
        assert.strictEqual((await logs()).length, 0);
    });

    it("cannot bypass authorization with a matching ETag or alternate route casing", async () => {
        const modified = sandbox.stub(QueryCacher, "getKeyLastModified").resolves(new Date(123456));
        const headers = { "If-None-Match": '"skipSegments;BV1xx411c7mD;YouTube;123456"' };
        for (const url of ["/api/cidReplacement", "/API/CIDREPLACEMENT/"]) {
            assert.strictEqual((await httpClient.post(url, report, { headers })).status, 403);
            assert.strictEqual((await httpClient.get(url, { params: report, headers })).status, 403);
            assert.strictEqual((await httpClient.head(url, { params: report, headers })).status, 403);
        }
        assert.strictEqual(modified.callCount, 0);
        assert.strictEqual(details.callCount, 0);
    });

    it("does not grant migration access to temporary VIPs", async () => {
        const key = `vip.temp.${getHash("cid-temporary-vip")}`;
        await redis.setEx(key, 60, "1");
        try {
            assert.strictEqual((await httpClient.post("/api/cidReplacement", { ...report, userID: "cid-temporary-vip" })).status, 403);
            assert.strictEqual(details.callCount, 0);
        } finally {
            await redis.del(key);
        }
    });

    it("accepts a VIP private userID in the POST body without storing or returning it", async () => {
        const response = await httpClient.post("/api/cidReplacement", { ...report, userID: privateUserID });
        assert.strictEqual(response.data.status, "migrated");
        assert.ok(!JSON.stringify(response.data).includes(privateUserID));
        assert.ok(!JSON.stringify(await logs()).includes(privateUserID));
        assert.ok(!JSON.stringify((await client.get("/api/cidReplacement", { params: report })).data).includes(privateUserID));
    });

    it("rejects conflicting credentials and does not accept private IDs in query strings", async () => {
        assert.strictEqual((await client.post("/api/cidReplacement", { ...report, userID: "ordinary-user" })).status, 403);
        assert.strictEqual(
            (
                await httpClient.post(
                    "/api/cidReplacement",
                    { ...report, userID: privateUserID },
                    { headers: { Authorization: "Basic invalid" } },
                )
            ).status,
            403,
        );
        assert.strictEqual((await httpClient.get("/api/cidReplacement", { params: { ...report, userID: privateUserID } })).status, 403);
        assert.strictEqual(details.callCount, 0);
    });

    it("rechecks VIP membership for cached results and rejects revoked users", async () => {
        await client.post("/api/cidReplacement", report);
        await db.prepare("run", `DELETE FROM "vipUsers" WHERE "userID" = ?`, [getHash(privateUserID)]);
        const calls = details.callCount;
        assert.strictEqual((await client.post("/api/cidReplacement", report)).status, 403);
        assert.strictEqual((await client.get("/api/cidReplacement", { params: report })).status, 403);
        assert.strictEqual(details.callCount, calls);
    });

    it("fails closed when the VIP lookup fails", async () => {
        sandbox.stub(vipService, "isUserVIP").rejects(new Error("database unavailable"));
        assert.strictEqual((await client.post("/api/cidReplacement", report, { validateStatus: () => true })).status, 503);
        assert.strictEqual((await client.get("/api/cidReplacement", { params: report, validateStatus: () => true })).status, 503);
        assert.strictEqual(details.callCount, 0);
    });

    it("allows Authorization in browser preflights without requiring credentials", async () => {
        const response = await httpClient.options("/api/cidReplacement", {
            headers: {
                Origin: "https://example.com",
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "authorization,content-type",
            },
        });
        assert.strictEqual(response.status, 200);
        assert.ok(response.headers["access-control-allow-headers"].toLowerCase().includes("authorization"));
    });

    it("updates the verified UUIDs in place, preserves votes/views and logs exactly what moved", async () => {
        assert.strictEqual((await querySegmentsByHash(prefix, spec, ip)).videos[videoID].segments.length, 2);
        const response = await client.post("/api/cidReplacement", report);
        assert.strictEqual(response.status, 200);
        assert.strictEqual(response.data.status, "migrated");
        assert.deepStrictEqual(
            response.data.migratedSegments.map((s: any) => [s.UUID, s.originCid]),
            [["cid-old", oldCid]],
        );
        const rows = await db.prepare(
            "all",
            `SELECT "cid", "UUID", "votes", "views", "hidden" FROM "sponsorTimes" WHERE "videoID" = ? ORDER BY "UUID"`,
            [videoID],
        );
        assert.deepStrictEqual(rows, [
            { cid: newCid, UUID: "cid-new", votes: 0, views: 5, hidden: 0 },
            { cid: newCid, UUID: "cid-old", votes: 10, views: 5, hidden: 0 },
        ]);
        assert.strictEqual((await logs()).length, 1);
        assert.strictEqual((await logs())[0].id, response.data.migrationId);
        assert.strictEqual((await querySegmentsByHash(prefix, { ...spec, cid: newCid }, ip)).videos[videoID].segments.length, 1);
        assert.strictEqual((await querySegmentsByHash(prefix, { ...spec, cid: oldCid }, ip)).videos[videoID], undefined);
        assert.deepStrictEqual(
            (await privateRows()).map((r: any) => r.cid),
            [newCid],
        );
    });

    it("does not read migration tables or proofs during ordinary segment and label queries", async () => {
        await client.post("/api/cidReplacement", report);
        const queries = sandbox.spy(db, "prepare");
        await querySegmentsByHash(prefix, spec, ip);
        await queryVideoLabelsByVideoID(videoID, Service.YouTube);
        await queryVideoLabelsByHash(prefix, Service.YouTube);
        assert.ok(!queries.getCalls().some((c) => /cidMigration|cidReplacement|cidPreview/.test(c.args[1])));
    });

    it("remains idempotent and discoverable after all temporary files and Redis keys are lost", async () => {
        const first = await client.post("/api/cidReplacement", report);
        const calls = details.callCount;
        await redis.delPattern("cidMigration.*");
        await fs.rm(config.cidReplacement.cacheDirectory, { recursive: true, force: true });
        const status = await client.get("/api/cidReplacement", { params: report });
        const again = await client.post("/api/cidReplacement", report);
        assert.strictEqual(status.data.migrationId, first.data.migrationId);
        assert.strictEqual(again.data.migrationId, first.data.migrationId);
        assert.strictEqual(details.callCount, calls);
        assert.strictEqual((await logs()).length, 1);
    });

    it("retains private indexes for a partially migrated submission batch", async () => {
        await insert(oldCid, "cid-hidden");
        await db.prepare("run", `UPDATE "sponsorTimes" SET "hidden" = 1 WHERE "UUID" = 'cid-hidden'`);
        await client.post("/api/cidReplacement", report);
        assert.deepStrictEqual((await privateRows()).map((r: any) => r.cid).sort(), [oldCid, newCid].sort());
        assert.strictEqual((await db.prepare("get", `SELECT "cid" FROM "sponsorTimes" WHERE "UUID" = 'cid-hidden'`)).cid, oldCid);
        await db.prepare("run", `UPDATE "sponsorTimes" SET "shadowHidden" = 1 WHERE "UUID" = 'cid-old'`);
        await invalidateSegmentCaches({ videoID });
        assert.strictEqual((await querySegmentsByHash(prefix, spec, ip)).videos[videoID].segments[0].UUID, "cid-old");
        assert.strictEqual((await querySegmentsByHash(prefix, spec, "127.0.0.2" as IPAddress)).videos[videoID].segments[0].UUID, "cid-new");
    });

    it("does not move hidden, shadow-only or port-bound records without verification", async () => {
        for (const id of ["cid-hidden", "cid-shadow", "cid-ported"]) await insert(oldCid, id);
        await db.prepare("run", `UPDATE "sponsorTimes" SET "hidden" = 1 WHERE "UUID" = 'cid-hidden'`);
        await db.prepare("run", `UPDATE "sponsorTimes" SET "shadowHidden" = 1 WHERE "UUID" = 'cid-shadow'`);
        await db.prepare("run", `UPDATE "sponsorTimes" SET "portUUID" = 'binding' WHERE "UUID" = 'cid-ported'`);
        const response = await client.post("/api/cidReplacement", report);
        assert.deepStrictEqual(
            response.data.migratedSegments.map((s: any) => s.UUID),
            ["cid-old"],
        );
        assert.strictEqual(
            (await db.prepare("get", `SELECT COUNT(*) AS n FROM "sponsorTimes" WHERE "videoID" = ? AND "cid" = ?`, [videoID, oldCid])).n,
            3,
        );
    });

    it("revalidates later-unhidden records and appends a new migration batch", async () => {
        await insert(oldCid, "cid-hidden");
        await db.prepare("run", `UPDATE "sponsorTimes" SET "hidden" = 1 WHERE "UUID" = 'cid-hidden'`);
        await client.post("/api/cidReplacement", report);
        await db.prepare("run", `UPDATE "sponsorTimes" SET "hidden" = 0 WHERE "UUID" = 'cid-hidden'`);
        const second = await client.post("/api/cidReplacement", report);
        assert.strictEqual(second.data.status, "migrated");
        assert.deepStrictEqual(
            second.data.migratedSegments.map((s: any) => s.UUID),
            ["cid-hidden"],
        );
        assert.strictEqual((await logs()).length, 2);
        assert.strictEqual((await privateRows()).length, 1);
        assert.strictEqual(fingerprint.callCount, 2);
    });

    it("rolls back public CIDs and private indexes if the migration log cannot be written", async () => {
        if (db instanceof Postgres) {
            await db.prepare(
                "run",
                `CREATE FUNCTION cid_migration_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test log failure'; END $$`,
            );
            await db.prepare(
                "run",
                `CREATE TRIGGER cid_migration_fail BEFORE INSERT ON "cidMigrationLog" FOR EACH ROW EXECUTE FUNCTION cid_migration_fail()`,
            );
        } else {
            await db.prepare(
                "run",
                `CREATE TRIGGER cid_migration_fail BEFORE INSERT ON "cidMigrationLog" BEGIN SELECT RAISE(ABORT, 'test log failure'); END`,
            );
        }
        assert.strictEqual((await client.post("/api/cidReplacement", report, { validateStatus: () => true })).status, 500);
        assert.strictEqual((await db.prepare("get", `SELECT "cid" FROM "sponsorTimes" WHERE "UUID" = 'cid-old'`)).cid, oldCid);
        assert.deepStrictEqual(
            (await privateRows()).map((r: any) => r.cid),
            [oldCid],
        );
        assert.strictEqual((await logs()).length, 0);
    });

    it("aborts rather than migrating a segment edited while previews were being checked", async () => {
        details.onSecondCall().callsFake(async () => {
            await db.prepare("run", `UPDATE "sponsorTimes" SET "startTime" = 90 WHERE "UUID" = 'cid-old'`);
            return metadata();
        });
        const response = await client.post("/api/cidReplacement", report);
        assert.strictEqual(response.status, 409);
        assert.strictEqual(response.data.error, "segments_changed_during_verification");
        assert.strictEqual((await db.prepare("get", `SELECT "cid" FROM "sponsorTimes" WHERE "UUID" = 'cid-old'`)).cid, oldCid);
        assert.strictEqual((await logs()).length, 0);
    });

    it("rolls back PostgreSQL writes when ownership is lost before COMMIT", async function () {
        if (!(db instanceof Postgres)) this.skip();
        const send = redis.sendCommand.bind(redis);
        let reads = 0;
        sandbox.stub(redis, "sendCommand").callsFake((args) => {
            if (args[0] === "GET" && args[1] === CID_WORKER_KEY && ++reads === 3) return Promise.resolve(null);
            return send(args);
        });
        assert.strictEqual((await client.post("/api/cidReplacement", report, { validateStatus: () => true })).status, 503);
        assert.strictEqual((await logs()).length, 0);
        const row: any = await db.prepare("get", `SELECT "cid" FROM "sponsorTimes" WHERE "UUID" = 'cid-old'`);
        assert.strictEqual(row.cid, oldCid);
    });

    it("keeps strict source checks and records failures only in expiring files", async () => {
        await db.prepare("run", `UPDATE "sponsorTimes" SET "startTime" = 120, "endTime" = 130 WHERE "UUID" = 'cid-old'`);
        const next = equivalent();
        next.frames[25] = preview(2).frames[25];
        fingerprint.withArgs(videoID, newCid).resolves(next);
        const response = await client.post("/api/cidReplacement", report);
        assert.strictEqual(response.data.reason, "segment_region_changed");
        assert.strictEqual((await logs()).length, 0);
        const ttl = ((await fs.stat(getCidDiskCache().filePath(resultKey(videoID, oldCid, newCid)))).mtimeMs - Date.now()) / 1000;
        assert.ok(ttl > 0 && ttl <= 86400);
        assert.strictEqual((await db.prepare("get", `SELECT "hidden", "cid" FROM "sponsorTimes" WHERE "UUID" = 'cid-old'`)).hidden, 0);
        await getCidDiskCache().delete(resultKey(videoID, oldCid, newCid));
        assert.strictEqual((await client.get("/api/cidReplacement", { params: report })).status, 404);
    });

    it("does not let an unrelated target-CID interval veto a verified source UUID", async () => {
        await db.prepare("run", `UPDATE "sponsorTimes" SET "startTime" = 120, "endTime" = 130 WHERE "UUID" = 'cid-new'`);
        const next = equivalent();
        next.frames[25] = preview(2).frames[25];
        fingerprint.withArgs(videoID, newCid).resolves(next);
        const response = await client.post("/api/cidReplacement", report);
        assert.strictEqual(response.data.reason, "segments_migrated");
        assert.deepStrictEqual(
            response.data.migratedSegments.map((s: any) => s.UUID),
            ["cid-old"],
        );
    });

    it("retains known video metadata when pagelist supplies only current page data", async () => {
        await db.prepare(
            "run",
            `UPDATE "videoInfo" SET "channelID" = 'known-channel', "title" = 'known-title', "published" = 123 WHERE "videoID" = ? AND "cid" = ?`,
            [videoID, oldCid],
        );
        details.resolves({ videoId: videoID, page: [{ cid: newCid, page: 1, duration: 300, part: "current-part" }] });
        const response = await client.post("/api/cidReplacement", report);
        assert.strictEqual(response.status, 200);
        assert.strictEqual(response.data.status, "migrated");
        const saved = await db.prepare(
            "get",
            `SELECT "channelID", "title", "published", "partTitile" FROM "videoInfo" WHERE "videoID" = ? AND "cid" = ?`,
            [videoID, newCid],
        );
        assert.deepStrictEqual(saved, { channelID: "known-channel", title: "known-title", published: 123, partTitile: "current-part" });
    });

    it("does not overwrite existing target metadata with historical values", async () => {
        await db.prepare(
            "run",
            `INSERT INTO "videoInfo" ("videoID", "cid", "channelID", "title", "part", "partTitile", "published") VALUES (?, ?, 'current-channel', 'current-title', 1, 'current-part', 456)`,
            [videoID, newCid],
        );
        details.resolves({ videoId: videoID, page: [{ cid: newCid, page: 1, duration: 300, part: "api-part" }] });
        const response = await client.post("/api/cidReplacement", report);
        assert.strictEqual(response.status, 200);
        const saved = await db.prepare(
            "get",
            `SELECT "channelID", "title", "published", "partTitile" FROM "videoInfo" WHERE "videoID" = ? AND "cid" = ?`,
            [videoID, newCid],
        );
        assert.deepStrictEqual(saved, { channelID: "current-channel", title: "current-title", published: 456, partTitile: "current-part" });
    });

    it("migrates only passing UUIDs, retaining failed records and both private batch indexes", async () => {
        await insert(oldCid, "cid-retained");
        await db.prepare("run", `UPDATE "sponsorTimes" SET "startTime" = 180, "endTime" = 200 WHERE "UUID" = 'cid-retained'`);
        const next = equivalent();
        next.frames[38] = preview(2).frames[38];
        fingerprint.withArgs(videoID, newCid).resolves(next);
        const response = await client.post("/api/cidReplacement", report);
        assert.strictEqual(response.data.reason, "segments_partially_migrated");
        assert.deepStrictEqual(
            response.data.migratedSegments.map((s: any) => s.UUID),
            ["cid-old"],
        );
        assert.deepStrictEqual((await privateRows()).map((r: any) => r.cid).sort(), [oldCid, newCid].sort());
        const retained = await db.prepare("get", `SELECT "cid", "hidden" FROM "sponsorTimes" WHERE "UUID" = 'cid-retained'`);
        assert.deepStrictEqual(retained, { cid: oldCid, hidden: 0 });
        assert.strictEqual((await client.post("/api/cidReplacement", report)).data.status, "rejected");
        assert.strictEqual((await logs()).length, 1);
        assert.strictEqual((await client.get("/api/cidReplacement", { params: report })).data.reason, "segments_partially_migrated");
    });

    it("does not reuse a pair-level failure after a new eligible UUID is submitted", async () => {
        const next = equivalent();
        next.frames[20] = preview(2).frames[20];
        fingerprint.withArgs(videoID, newCid).resolves(next);
        assert.strictEqual((await client.post("/api/cidReplacement", report)).data.status, "rejected");
        await insert(oldCid, "cid-later");
        await db.prepare("run", `UPDATE "sponsorTimes" SET "startTime" = 200, "endTime" = 210 WHERE "UUID" = 'cid-later'`);
        const response = await client.post("/api/cidReplacement", report);
        assert.strictEqual(response.data.reason, "segments_partially_migrated");
        assert.deepStrictEqual(
            response.data.migratedSegments.map((s: any) => s.UUID),
            ["cid-later"],
        );
        assert.strictEqual((await db.prepare("get", `SELECT "cid" FROM "sponsorTimes" WHERE "UUID" = 'cid-old'`)).cid, oldCid);
    });

    it("does not reuse a failure after the same UUID's interval changes", async () => {
        const next = equivalent();
        next.frames[20] = preview(2).frames[20];
        fingerprint.withArgs(videoID, newCid).resolves(next);
        assert.strictEqual((await client.post("/api/cidReplacement", report)).data.status, "rejected");
        await db.prepare("run", `UPDATE "sponsorTimes" SET "startTime" = 200, "endTime" = 210 WHERE "UUID" = 'cid-old'`);
        assert.strictEqual((await client.post("/api/cidReplacement", report)).data.status, "migrated");
    });

    it("caches transient failures for ten minutes without writing a migration log", async () => {
        fingerprint.withArgs(videoID, oldCid).rejects(new PreviewUnavailable("bilibili_api_unavailable"));
        assert.strictEqual((await client.post("/api/cidReplacement", report)).data.status, "inconclusive");
        await client.post("/api/cidReplacement", report);
        assert.strictEqual(fingerprint.callCount, 1);
        assert.strictEqual((await logs()).length, 0);
        const ttl = ((await fs.stat(getCidDiskCache().filePath(resultKey(videoID, oldCid, newCid)))).mtimeMs - Date.now()) / 1000;
        assert.ok(ttl > 0 && ttl <= 600);
    });

    it("expires preview features on disk without retaining them in SQL or Redis", async () => {
        const writes = sandbox.spy(redis, "setEx");
        await client.post("/api/cidReplacement", report);
        const ttl = ((await fs.stat(getCidDiskCache().filePath(previewKey(videoID, oldCid)))).mtimeMs - Date.now()) / 1000;
        assert.ok(ttl > 0 && ttl <= 7 * 86400);
        assert.ok(!writes.getCalls().some((c) => String(c.args[0]).startsWith("cidMigration.")));
        assert.strictEqual(await redis.get(previewKey(videoID, oldCid)), null);
        const catalog =
            db instanceof Postgres
                ? await db.prepare("all", `SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'cid%'`)
                : await db.prepare("all", `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'cid%'`);
        assert.deepStrictEqual(
            catalog.map((r: any) => r.name),
            ["cidMigrationLog"],
        );
    });

    it("tracks original sources through successive successful replacements", async () => {
        await client.post("/api/cidReplacement", report);
        details.resolves(metadata("1234"));
        fingerprint.withArgs(videoID, "1234").resolves({ ...equivalent(), imageUrls: ["https://i0.hdslb.com/third.jpg"] });
        const second = await client.post("/api/cidReplacement", { videoID, oldCid: newCid, newCid: "1234" });
        assert.strictEqual(second.data.status, "migrated");
        assert.deepStrictEqual(
            second.data.migratedSegments.map((s: any) => [s.UUID, s.originCid]),
            [
                ["cid-new", newCid],
                ["cid-old", oldCid],
            ],
        );
        assert.strictEqual(second.data.evidence.originChecks[0].cid, oldCid);
        assert.strictEqual((await logs()).length, 2);
        assert.ok(
            (await db.prepare("all", `SELECT "cid" FROM "sponsorTimes" WHERE "videoID" = ?`, [videoID])).every(
                (s: any) => s.cid === "1234",
            ),
        );
    });

    it("does not accumulate individually acceptable changes without checking the original", async () => {
        const bright = (amount: number, url: string) => {
            const p = equivalent();
            p.imageUrls = [url];
            p.frames.forEach(
                (f) => (f.pixels = Buffer.from(Buffer.from(f.pixels, "base64").map((x) => Math.min(255, x + amount))).toString("base64")),
            );
            return p;
        };
        fingerprint.withArgs(videoID, newCid).resolves(bright(22, "https://i0.hdslb.com/second.jpg"));
        assert.strictEqual((await client.post("/api/cidReplacement", report)).data.status, "migrated");
        details.resolves(metadata("1234"));
        fingerprint.withArgs(videoID, "1234").resolves(bright(44, "https://i0.hdslb.com/third.jpg"));
        const response = await client.post("/api/cidReplacement", { videoID, oldCid: newCid, newCid: "1234" });
        assert.strictEqual(response.data.reason, "segments_partially_migrated");
        assert.deepStrictEqual(
            response.data.migratedSegments.map((s: any) => s.UUID),
            ["cid-new"],
        );
        assert.ok(response.data.evidence.segmentChecks.find((s: any) => s.UUID === "cid-old").reason.startsWith("origin_"));
        assert.strictEqual((await logs()).length, 2);
        assert.strictEqual((await db.prepare("get", `SELECT "cid" FROM "sponsorTimes" WHERE "UUID" = 'cid-old'`)).cid, newCid);
    });

    it("does not guess origin equivalence after its cache and upstream preview disappear", async () => {
        await client.post("/api/cidReplacement", report);
        await getCidDiskCache().delete(previewKey(videoID, oldCid));
        fingerprint.withArgs(videoID, oldCid).rejects(new PreviewUnavailable("old_preview_gone"));
        details.resolves(metadata("1234"));
        fingerprint.withArgs(videoID, "1234").resolves({ ...equivalent(), imageUrls: ["https://i0.hdslb.com/third.jpg"] });
        const response = await client.post("/api/cidReplacement", { videoID, oldCid: newCid, newCid: "1234" });
        assert.strictEqual(response.data.status, "inconclusive");
        assert.strictEqual((await logs()).length, 1);
    });

    it("rejects malformed parameters and unknown historical CIDs before network work", async () => {
        for (const body of [
            { ...report, newCid: oldCid },
            { ...report, oldCid: 123 },
            { ...report, similarity: 1 },
            { ...report, videoID: "invalid" },
        ]) {
            assert.strictEqual((await client.post("/api/cidReplacement", body)).status, 400);
        }
        assert.strictEqual((await client.post("/api/cidReplacement", { ...report, oldCid: "999" })).status, 422);
        assert.strictEqual(details.callCount, 0);
    });

    it("rejects historical and current multi-part layouts even with equal durations", async () => {
        await db.prepare("run", `UPDATE "videoInfo" SET "part" = 2 WHERE "videoID" = ?`, [videoID]);
        assert.strictEqual((await client.post("/api/cidReplacement", report)).status, 422);
        await db.prepare("run", `UPDATE "videoInfo" SET "part" = 1 WHERE "videoID" = ?`, [videoID]);
        details.resolves({ ...metadata(), page: [...metadata().page, { cid: oldCid, page: 2, duration: 300, part: "other" }] });
        assert.strictEqual((await client.post("/api/cidReplacement", report)).data.reason, "multipart_video");
        assert.strictEqual(fingerprint.callCount, 0);
    });

    it("requires the authoritative new CID and unchanged duration", async () => {
        assert.strictEqual((await client.post("/api/cidReplacement", { ...report, newCid: "1234" })).data.reason, "new_cid_not_current");
        await db.prepare("run", `UPDATE "sponsorTimes" SET "videoDuration" = 298 WHERE "UUID" = 'cid-old'`);
        assert.strictEqual((await client.post("/api/cidReplacement", report)).data.reason, "duration_mismatch");
        assert.strictEqual(fingerprint.callCount, 0);
    });

    it("does not migrate if the platform changes CID during verification", async () => {
        details.onSecondCall().resolves(metadata("1234"));
        assert.strictEqual((await client.post("/api/cidReplacement", report)).data.reason, "video_changed_during_verification");
        assert.strictEqual((await logs()).length, 0);
    });

    it("uses token-safe Redis concurrency control and refuses Redis outages", async () => {
        const lease = await acquireCidWorker();
        assert.ok(lease);
        assert.strictEqual((await client.post("/api/cidReplacement", report)).status, 429);
        await redis.del(CID_WORKER_KEY);
        const second = await acquireCidWorker();
        await lease.release();
        assert.strictEqual(await second.valid(), true);
        await second.release();
        sandbox.stub(redis, "sendCommand").rejects(new Error("Redis offline"));
        assert.strictEqual((await client.post("/api/cidReplacement", report, { validateStatus: () => true })).status, 503);
        assert.strictEqual(details.callCount, 0);
        assert.strictEqual((await logs()).length, 0);
    });

    it("honours disabled and read-only service modes", async () => {
        config.cidReplacement.enabled = false;
        assert.strictEqual((await client.post("/api/cidReplacement", report, { validateStatus: () => true })).status, 503);
        config.cidReplacement.enabled = true;
        config.mode = "mirror";
        assert.strictEqual((await client.post("/api/cidReplacement", report)).status, 405);
        assert.strictEqual(details.callCount, 0);
    });
});
