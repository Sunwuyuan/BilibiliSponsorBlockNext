import assert from "assert";
import sinon from "sinon";
import { config } from "../../src/config";
import { db, privateDB } from "../../src/databases/databases";
import { getHash } from "../../src/utils/HashCacheUtil";
import { client } from "../utils/httpClient";
import { ImportMock } from "ts-mock-imports";
import * as SegmentCache from "../../src/service/segment/segmentCache";
import { QueryCacher } from "../../src/utils/queryCacher";
import * as ReputationService from "../../src/service/reputationService";

describe("getSkipSegments shadow-hidden visibility", () => {
    const endpoint = "/api/skipSegments";
    const matchingVideoID = "shadow-visible-to-owner";
    const hiddenVideoID = "shadow-hidden-from-others";
    const highLoadVideoID = "shadow-hidden-under-load";
    const multiCidVideoID = "query-all-cids";
    const touchingVideoID = "query-touching-segments";
    const voteBoundaryVideoID = "query-vote-boundary";
    const exactOverlapVideoID = "query-exact-overlap-boundary";
    const belowOverlapVideoID = "query-below-overlap-boundary";
    const lockedPriorityVideoID = "query-locked-priority";
    const exactMixedActionOverlapVideoID = "query-exact-mixed-action-overlap";
    const belowMixedActionOverlapVideoID = "query-below-mixed-action-overlap";
    const reputationPriorityVideoID = "query-reputation-priority";
    const shadowLookupRejectVideoID = "shadow-private-lookup-reject";
    const shadowLookupThrowVideoID = "shadow-private-lookup-throw";
    const privateHighLoadVideoID = "shadow-private-high-load";
    const reputationFailureVideoID = "query-reputation-failure";
    const visibleHighLoadVideoID = "query-visible-high-load";
    const legacyPoiMixedVideoID = "query-legacy-poi-mixed";

    before(async () => {
        const publicInsert = `INSERT INTO "sponsorTimes"
            ("videoID", "cid", "startTime", "endTime", "votes", "locked", "UUID", "userID", "timeSubmitted", "views", "category", "actionType", "service", "videoDuration", "hidden", "shadowHidden", "hashedVideoID", "description")
            VALUES(?, '1', 1, 10, 0, 0, ?, 'shadow-user', ?, 0, 'sponsor', 'skip', 'YouTube', 100, 0, 1, ?, '')`;
        const privateInsert = `INSERT INTO "sponsorTimes" ("videoID", "cid", "hashedIP", "timeSubmitted", "service")
            VALUES(?, '1', ?, ?, 'YouTube')`;
        const ownerHashedIP = getHash(`127.0.0.1${config.globalSalt}`);

        await db.prepare("run", publicInsert, [matchingVideoID, "shadow-owner-uuid", 101, getHash(matchingVideoID, 1)]);
        await privateDB.prepare("run", privateInsert, [matchingVideoID, ownerHashedIP, 101]);

        await db.prepare("run", publicInsert, [hiddenVideoID, "shadow-other-uuid", 102, getHash(hiddenVideoID, 1)]);
        await privateDB.prepare("run", privateInsert, [hiddenVideoID, getHash(`another-ip${config.globalSalt}`), 102]);

        await db.prepare("run", publicInsert, [highLoadVideoID, "shadow-load-uuid", 103, getHash(highLoadVideoID, 1)]);
        await privateDB.prepare("run", privateInsert, [highLoadVideoID, ownerHashedIP, 103]);

        const multiCidInsert = `INSERT INTO "sponsorTimes"
            ("videoID", "cid", "startTime", "endTime", "votes", "locked", "UUID", "userID", "timeSubmitted", "views", "category", "actionType", "service", "videoDuration", "hidden", "shadowHidden", "hashedVideoID", "description")
            VALUES(?, ?, ?, ?, 0, 0, ?, 'multi-cid-user', ?, 0, 'sponsor', 'skip', 'YouTube', 100, 0, 0, ?, '')`;
        await db.prepare("run", multiCidInsert, [multiCidVideoID, "1", 1, 10, "multi-cid-1", 201, getHash(multiCidVideoID, 1)]);
        await db.prepare("run", multiCidInsert, [multiCidVideoID, "2", 20, 30, "multi-cid-2", 202, getHash(multiCidVideoID, 1)]);
        await db.prepare("run", multiCidInsert, [touchingVideoID, "1", 0, 10, "touching-segment-1", 203, getHash(touchingVideoID, 1)]);
        await db.prepare("run", multiCidInsert, [touchingVideoID, "1", 10, 20, "touching-segment-2", 204, getHash(touchingVideoID, 1)]);

        const boundaryInsert = `INSERT INTO "sponsorTimes"
            ("videoID", "cid", "startTime", "endTime", "votes", "locked", "UUID", "userID", "timeSubmitted", "views", "category", "actionType", "service", "videoDuration", "hidden", "shadowHidden", "hashedVideoID", "description")
            VALUES(?, '1', ?, ?, ?, 0, ?, 'boundary-user', ?, 0, 'sponsor', 'skip', 'YouTube', 100, 0, 0, ?, '')`;
        await db.prepare("run", boundaryInsert, [
            voteBoundaryVideoID,
            0,
            10,
            -2,
            "vote-boundary-hidden",
            205,
            getHash(voteBoundaryVideoID, 1),
        ]);
        await db.prepare("run", boundaryInsert, [
            voteBoundaryVideoID,
            20,
            30,
            -1,
            "vote-boundary-visible",
            206,
            getHash(voteBoundaryVideoID, 1),
        ]);
        await db.prepare("run", boundaryInsert, [exactOverlapVideoID, 0, 10, 1, "overlap-exact-1", 207, getHash(exactOverlapVideoID, 1)]);
        await db.prepare("run", boundaryInsert, [exactOverlapVideoID, 9, 10, 1, "overlap-exact-2", 208, getHash(exactOverlapVideoID, 1)]);
        await db.prepare("run", boundaryInsert, [belowOverlapVideoID, 0, 10, 1, "overlap-below-1", 209, getHash(belowOverlapVideoID, 1)]);
        await db.prepare("run", boundaryInsert, [
            belowOverlapVideoID,
            9.01,
            10,
            1,
            "overlap-below-2",
            210,
            getHash(belowOverlapVideoID, 1),
        ]);
        await db.prepare("run", boundaryInsert, [
            lockedPriorityVideoID,
            40,
            50,
            100,
            "locked-priority-visible",
            211,
            getHash(lockedPriorityVideoID, 1),
        ]);
        await db.prepare("run", boundaryInsert, [
            lockedPriorityVideoID,
            40,
            50,
            -2,
            "locked-priority-hidden",
            212,
            getHash(lockedPriorityVideoID, 1),
        ]);
        await db.prepare("run", `UPDATE "sponsorTimes" SET "locked" = 1 WHERE "UUID" = 'locked-priority-visible'`);
        await db.prepare("run", `UPDATE "sponsorTimes" SET "hidden" = 1 WHERE "UUID" = 'locked-priority-hidden'`);

        const groupingInsert = `INSERT INTO "sponsorTimes"
            ("videoID", "cid", "startTime", "endTime", "votes", "locked", "UUID", "userID", "timeSubmitted", "views", "category", "actionType", "service", "videoDuration", "reputation", "hidden", "shadowHidden", "hashedVideoID", "description")
            VALUES(?, '1', ?, ?, ?, 0, ?, ?, ?, 0, 'sponsor', ?, 'YouTube', 100, ?, 0, 0, ?, '')`;
        await db.prepare("run", groupingInsert, [
            exactMixedActionOverlapVideoID,
            0,
            10,
            2,
            "mixed-action-exact-skip",
            "mixed-owner-1",
            213,
            "skip",
            0,
            getHash(exactMixedActionOverlapVideoID, 1),
        ]);
        await db.prepare("run", groupingInsert, [
            exactMixedActionOverlapVideoID,
            4,
            10,
            1,
            "mixed-action-exact-mute",
            "mixed-owner-2",
            214,
            "mute",
            0,
            getHash(exactMixedActionOverlapVideoID, 1),
        ]);
        await db.prepare("run", groupingInsert, [
            belowMixedActionOverlapVideoID,
            0,
            10,
            2,
            "mixed-action-below-skip",
            "mixed-owner-3",
            215,
            "skip",
            0,
            getHash(belowMixedActionOverlapVideoID, 1),
        ]);
        await db.prepare("run", groupingInsert, [
            belowMixedActionOverlapVideoID,
            4.01,
            10,
            1,
            "mixed-action-below-mute",
            "mixed-owner-4",
            216,
            "mute",
            0,
            getHash(belowMixedActionOverlapVideoID, 1),
        ]);
        await db.prepare("run", groupingInsert, [
            reputationPriorityVideoID,
            0,
            10,
            0,
            "reputation-lower",
            "reputation-owner-low",
            217,
            "skip",
            0,
            getHash(reputationPriorityVideoID, 1),
        ]);
        await db.prepare("run", groupingInsert, [
            reputationPriorityVideoID,
            0.5,
            10.5,
            0,
            "reputation-higher",
            "reputation-owner-high",
            218,
            "skip",
            2,
            getHash(reputationPriorityVideoID, 1),
        ]);

        await db.prepare("run", publicInsert, [
            shadowLookupRejectVideoID,
            "shadow-lookup-reject-uuid",
            219,
            getHash(shadowLookupRejectVideoID, 1),
        ]);
        await db.prepare("run", publicInsert, [
            shadowLookupThrowVideoID,
            "shadow-lookup-throw-uuid",
            220,
            getHash(shadowLookupThrowVideoID, 1),
        ]);
        await db.prepare("run", publicInsert, [
            privateHighLoadVideoID,
            "shadow-private-load-uuid",
            221,
            getHash(privateHighLoadVideoID, 1),
        ]);
        await privateDB.prepare("run", privateInsert, [privateHighLoadVideoID, ownerHashedIP, 221]);
        await db.prepare("run", groupingInsert, [
            reputationFailureVideoID,
            1,
            10,
            1,
            "reputation-failure-uuid",
            "reputation-failure-owner",
            222,
            "skip",
            1,
            getHash(reputationFailureVideoID, 1),
        ]);
        await db.prepare("run", groupingInsert, [
            visibleHighLoadVideoID,
            1,
            10,
            1,
            "visible-high-load-uuid",
            "visible-high-load-owner",
            223,
            "skip",
            1,
            getHash(visibleHighLoadVideoID, 1),
        ]);
        await db.prepare("run", groupingInsert, [
            legacyPoiMixedVideoID,
            1,
            10,
            1,
            "legacy-mixed-sponsor",
            "legacy-mixed-owner-1",
            224,
            "skip",
            0,
            getHash(legacyPoiMixedVideoID, 1),
        ]);
        await db.prepare(
            "run",
            `INSERT INTO "sponsorTimes"
            ("videoID", "cid", "startTime", "endTime", "votes", "locked", "UUID", "userID", "timeSubmitted", "views", "category", "actionType", "service", "videoDuration", "reputation", "hidden", "shadowHidden", "hashedVideoID", "description")
            VALUES(?, '1', 20, 20, 1, 0, 'legacy-mixed-poi', 'legacy-mixed-owner-2', 225, 0, 'poi_highlight', 'poi', 'YouTube', 100, 0, 0, 0, ?, '')`,
            [legacyPoiMixedVideoID, getHash(legacyPoiMixedVideoID, 1)],
        );
    });

    it("returns a shadow-hidden segment to the IP that submitted it", async () => {
        const response = await client.get(endpoint, { params: { videoID: matchingVideoID } });

        assert.strictEqual(response.status, 200);
        assert.deepStrictEqual(
            response.data.map((segment: { UUID: string }) => segment.UUID),
            ["shadow-owner-uuid"],
        );
    });

    it("does not return a shadow-hidden segment to a different IP", async () => {
        const response = await client.get(endpoint, { params: { videoID: hiddenVideoID } });

        assert.strictEqual(response.status, 200);
        assert.deepStrictEqual(response.data, []);
    });

    it("does not publicly cache a hash response that can vary by submitter IP", async () => {
        const prefix = getHash(matchingVideoID, 1).substring(0, 4);
        const response = await client.get(`${endpoint}/${prefix}`);

        assert.strictEqual(response.status, 200);
        assert.strictEqual(response.headers["cache-control"], "no-store");
        assert.strictEqual(response.headers["cloudflare-cdn-cache-control"], "no-store");
        assert.strictEqual(response.headers["cache-tag"], undefined);
    });

    it("keeps public cache headers for a hash response with no shadow-hidden candidates", async () => {
        const prefix = getHash(touchingVideoID, 1).substring(0, 32);
        const response = await client.get(`${endpoint}/${prefix}`);

        assert.strictEqual(response.status, 200);
        assert.strictEqual(response.headers["cache-control"], "no-cache");
        assert.strictEqual(response.headers["cloudflare-cdn-cache-control"], "public, max-age=300, stale-while-revalidate=60");
        assert.strictEqual(response.headers["cache-tag"], `sb-segments-${prefix.substring(0, 4)}`);
    });

    it("fails closed for shadow-hidden segments while the database is under high load", async () => {
        const highLoadStub = sinon.stub(db, "highLoad").returns(true);
        try {
            const response = await client.get(endpoint, { params: { videoID: highLoadVideoID } });

            assert.strictEqual(response.status, 200);
            assert.deepStrictEqual(response.data, []);
        } finally {
            highLoadStub.restore();
        }
    });

    it("fails closed for shadow-hidden segments while the private database is under high load", async () => {
        const highLoadStub = sinon.stub(privateDB, "highLoad").returns(true);
        try {
            const response = await client.get(endpoint, { params: { videoID: privateHighLoadVideoID } });

            assert.strictEqual(response.status, 200);
            assert.deepStrictEqual(response.data, []);
        } finally {
            highLoadStub.restore();
        }
    });

    it("returns segments from every cid when cid is omitted", async () => {
        const response = await client.get(endpoint, { params: { videoID: multiCidVideoID } });

        assert.strictEqual(response.status, 200);
        assert.deepStrictEqual(
            response.data
                .map((segment: { cid: string; UUID: string }) => ({ cid: segment.cid, UUID: segment.UUID }))
                .sort((a: { cid: string }, b: { cid: string }) => a.cid.localeCompare(b.cid)),
            [
                { cid: "1", UUID: "multi-cid-1" },
                { cid: "2", UUID: "multi-cid-2" },
            ],
        );
    });

    it("returns only the requested cid when cid is specified", async () => {
        const response = await client.get(endpoint, { params: { videoID: multiCidVideoID, cid: "2" } });

        assert.strictEqual(response.status, 200);
        assert.deepStrictEqual(
            response.data.map((segment: { cid: string; UUID: string }) => ({ cid: segment.cid, UUID: segment.UUID })),
            [{ cid: "2", UUID: "multi-cid-2" }],
        );
    });

    it("returns an empty array for a cid that has no segments", async () => {
        const response = await client.get(endpoint, { params: { videoID: multiCidVideoID, cid: "3" } });

        assert.strictEqual(response.status, 200);
        assert.deepStrictEqual(response.data, []);
    });

    for (const parameter of ["categories", "actionTypes"]) {
        it(`rejects an empty ${parameter} array`, async () => {
            const response = await client.get(endpoint, {
                params: { videoID: multiCidVideoID, [parameter]: "[]" },
            });

            assert.strictEqual(response.status, 400);
        });

        it(`rejects an empty ${parameter} array in a hash query`, async () => {
            const response = await client.get(`/api/skipSegments/${getHash(multiCidVideoID, 1).substring(0, 4)}`, {
                params: { [parameter]: "[]" },
            });

            assert.strictEqual(response.status, 400);
        });
    }

    it("keeps segments that only touch at an endpoint in separate groups", async () => {
        const response = await client.get(endpoint, { params: { videoID: touchingVideoID } });

        assert.strictEqual(response.status, 200);
        assert.deepStrictEqual(
            response.data.map((segment: { UUID: string }) => segment.UUID),
            ["touching-segment-1", "touching-segment-2"],
        );
    });

    it("includes minus one vote and excludes minus two votes", async () => {
        const response = await client.get(endpoint, { params: { videoID: voteBoundaryVideoID } });

        assert.strictEqual(response.status, 200);
        assert.deepStrictEqual(
            response.data.map((segment: { UUID: string; votes: number }) => ({ UUID: segment.UUID, votes: segment.votes })),
            [{ UUID: "vote-boundary-visible", votes: -1 }],
        );
    });

    it("groups same-type segments at exactly ten percent overlap", async () => {
        const response = await client.get(endpoint, { params: { videoID: exactOverlapVideoID } });

        assert.strictEqual(response.status, 200);
        assert.strictEqual(response.data.length, 1);
    });

    it("keeps same-type segments separate just below ten percent overlap", async () => {
        const response = await client.get(endpoint, { params: { videoID: belowOverlapVideoID } });

        assert.strictEqual(response.status, 200);
        assert.deepStrictEqual(
            response.data.map((segment: { UUID: string }) => segment.UUID),
            ["overlap-below-1", "overlap-below-2"],
        );
    });

    it("groups different action types at exactly sixty percent overlap", async () => {
        const response = await client.get(endpoint, { params: { videoID: exactMixedActionOverlapVideoID } });

        assert.strictEqual(response.status, 200);
        assert.deepStrictEqual(
            response.data.map((segment: { UUID: string }) => segment.UUID),
            ["mixed-action-exact-skip"],
        );
    });

    it("keeps different action types separate just below sixty percent overlap", async () => {
        const response = await client.get(endpoint, { params: { videoID: belowMixedActionOverlapVideoID } });

        assert.strictEqual(response.status, 200);
        assert.deepStrictEqual(
            response.data.map((segment: { UUID: string }) => segment.UUID),
            ["mixed-action-below-skip", "mixed-action-below-mute"],
        );
    });

    it("uses positive submitter reputation to break an overlapping vote tie", async () => {
        const response = await client.get(endpoint, { params: { videoID: reputationPriorityVideoID } });

        assert.strictEqual(response.status, 200);
        assert.deepStrictEqual(
            response.data.map((segment: { UUID: string }) => segment.UUID),
            ["reputation-higher"],
        );
    });

    it("still returns segments when submitter reputation lookup fails", async () => {
        const reputationStub = ImportMock.mockFunction(ReputationService, "getReputation");
        reputationStub.rejects(new Error("reputation database unavailable"));

        try {
            const response = await client.get(endpoint, { params: { videoID: reputationFailureVideoID } });

            assert.strictEqual(response.status, 200);
            assert.deepStrictEqual(
                response.data.map((segment: { UUID: string }) => segment.UUID),
                ["reputation-failure-uuid"],
            );
        } finally {
            reputationStub.restore();
        }
    });

    it("returns visible segments under high load without loading submitter reputation", async () => {
        const highLoadStub = sinon.stub(db, "highLoad").returns(true);
        try {
            const response = await client.get(endpoint, { params: { videoID: visibleHighLoadVideoID } });

            assert.strictEqual(response.status, 200);
            assert.deepStrictEqual(
                response.data.map((segment: { UUID: string }) => segment.UUID),
                ["visible-high-load-uuid"],
            );
        } finally {
            highLoadStub.restore();
        }
    });

    it("does not return POI results when only skip is requested", async () => {
        const response = await client.get(endpoint, {
            params: {
                videoID: legacyPoiMixedVideoID,
                categories: '["sponsor","poi_highlight"]',
                actionTypes: '["skip"]',
            },
        });

        assert.strictEqual(response.status, 200);
        assert.deepStrictEqual(
            response.data.map((segment: { UUID: string; actionType: string }) => ({
                UUID: segment.UUID,
                actionType: segment.actionType,
            })),
            [{ UUID: "legacy-mixed-sponsor", actionType: "skip" }],
        );
    });

    it("prefers the locked visible segment", async () => {
        const response = await client.get(endpoint, { params: { videoID: lockedPriorityVideoID } });

        assert.strictEqual(response.status, 200);
        assert.deepStrictEqual(
            response.data.map((segment: { UUID: string }) => segment.UUID),
            ["locked-priority-visible"],
        );
    });

    it("returns 500 when the segment data source fails", async () => {
        const queryStub = ImportMock.mockFunction(SegmentCache, "getSegmentsByHash");
        queryStub.rejects(new Error("database unavailable"));

        try {
            const response = await client.get(endpoint, {
                params: { videoID: "query-database-failure" },
                validateStatus: () => true,
            });

            assert.strictEqual(response.status, 500);
            assert.strictEqual(response.data, "Internal Server Error");
        } finally {
            queryStub.restore();
        }
    });

    it("returns 500 from a hash query when the segment data source fails", async () => {
        const queryStub = ImportMock.mockFunction(SegmentCache, "getSegmentsByHash");
        queryStub.rejects(new Error("database unavailable"));

        try {
            const response = await client.get("/api/skipSegments/abcd", { validateStatus: () => true });

            assert.strictEqual(response.status, 500);
            assert.strictEqual(response.data, "Internal Server Error");
        } finally {
            queryStub.restore();
        }
    });

    it("fails closed when the private shadow-visibility lookup rejects", async () => {
        const originalPrepare = privateDB.prepare.bind(privateDB);
        const prepareStub = sinon.stub(privateDB, "prepare").callsFake((mode: any, query: any, params: any, options: any) => {
            if (query.includes('SELECT "hashedIP" FROM "sponsorTimes"')) {
                return Promise.reject(new Error("private database unavailable"));
            }
            return originalPrepare(mode, query, params, options);
        });

        try {
            const response = await client.get(endpoint, { params: { videoID: shadowLookupRejectVideoID } });

            assert.strictEqual(response.status, 200);
            assert.deepStrictEqual(response.data, []);
        } finally {
            prepareStub.restore();
        }
    });

    it("fails closed when preparing a cached shadow-visibility lookup throws", async () => {
        const cacheStub = sinon.stub(QueryCacher, "get").callsFake((fetchData: () => Promise<unknown>, key: string) => {
            if (key.includes(".shadow.")) throw new Error("shadow cache unavailable");
            return fetchData();
        });

        try {
            const response = await client.get(endpoint, { params: { videoID: shadowLookupThrowVideoID } });

            assert.strictEqual(response.status, 200);
            assert.deepStrictEqual(response.data, []);
        } finally {
            cacheStub.restore();
        }
    });
});
