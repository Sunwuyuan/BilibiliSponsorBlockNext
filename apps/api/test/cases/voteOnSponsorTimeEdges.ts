import assert from "assert";
import sinon from "sinon";
import { db, privateDB } from "../../src/databases/databases";
import { acquireLock } from "../../src/service/redis/redisLock";
import { getHash } from "../../src/utils/HashCacheUtil";
import { client } from "../utils/httpClient";
import { config } from "../../src/config";
import { voteSegment } from "../../src/service/vote/voteService";
import { Category, IPAddress, SegmentUUID } from "../../src/types/segments.model";
import { UserID } from "../../src/types/user.model";
import { ImportMock } from "ts-mock-imports";
import * as VoteRepository from "../../src/dao/voteRepository";

describe("voteOnSponsorTime input and compatibility edges", () => {
    const endpoint = "/api/voteOnSponsorTime";
    const userID = "vote-edge-user";
    const vipUserID = "vote-edge-vip";
    const secondVipUserID = "vote-edge-second-vip";
    const vipUserHash = getHash(vipUserID);
    const userIDBoundary = 5;
    const minimumLengthUserID = "m".repeat(userIDBoundary);

    before(async () => {
        const insertSegment = `INSERT INTO "sponsorTimes"
            ("videoID", "cid", "startTime", "endTime", "votes", "locked", "UUID", "userID", "timeSubmitted", "views", "category", "actionType", "service", "videoDuration", "shadowHidden", "hidden", "hashedVideoID")
            VALUES(?, '1', 1, 10, 10, 0, ?, 'segment-owner', 0, 0, 'intro', 'skip', 'YouTube', 100, 0, 0, ?)`;

        for (const UUID of [
            "vote-edge-invalid-type",
            "vote-edge-db-error",
            "vote-edge-precheck-error",
            "vote-edge-concurrent-users",
            "vote-edge-category",
            "vote-edge-category-existing",
            "vote-edge-category-threshold",
            "vote-edge-category-odd-threshold",
            "vote-edge-category-incompatible",
            "vote-edge-short-user-id",
            "vote-edge-min-user-id",
            "vote-edge-body",
            "vote-edge-body-category",
            "vote-edge-vip-submitter-category",
        ]) {
            await db.prepare("run", insertSegment, [`${UUID}-video`, UUID, getHash(`${UUID}-video`, 1)]);
        }
        await db.prepare("run", `UPDATE "sponsorTimes" SET "userID" = ? WHERE "UUID" = 'vote-edge-vip-submitter-category'`, [vipUserHash]);
        await db.prepare(
            "run",
            `INSERT INTO "sponsorTimes"
            ("videoID", "cid", "startTime", "endTime", "votes", "locked", "UUID", "userID", "timeSubmitted", "views", "category", "actionType", "service", "videoDuration", "shadowHidden", "hidden", "hashedVideoID")
            VALUES('vote-duration-unavailable-video', '1', 1, 10, 1, 0, 'vote-duration-unavailable', 'segment-owner', 0, 0, 'intro', 'skip', 'YouTube', 100, 0, 0, ?)`,
            [getHash("vote-duration-unavailable-video", 1)],
        );
        await db.prepare("run", `UPDATE "sponsorTimes" SET "votes" = 4 WHERE "UUID" = 'vote-edge-category-threshold'`);
        await db.prepare("run", `UPDATE "sponsorTimes" SET "votes" = 5 WHERE "UUID" = 'vote-edge-category-odd-threshold'`);
        for (const storedType of [20, -3]) {
            const UUID = `vote-edge-stored-type-${storedType}`;
            await db.prepare("run", insertSegment, [`${UUID}-video`, UUID, getHash(`${UUID}-video`, 1)]);
            await privateDB.prepare("run", `INSERT INTO "votes" ("UUID", "userID", "hashedIP", "type") VALUES(?, ?, 'old-ip', ?)`, [
                UUID,
                getHash(vipUserID + UUID),
                storedType,
            ]);
        }

        await db.prepare("run", 'INSERT INTO "vipUsers" ("userID") VALUES (?)', [vipUserHash]);
        await db.prepare("run", 'INSERT INTO "vipUsers" ("userID") VALUES (?)', [getHash(secondVipUserID)]);
        await db.prepare("run", 'INSERT INTO "vipUsers" ("userID") VALUES (?)', [getHash(minimumLengthUserID)]);
        await privateDB.prepare(
            "run",
            `INSERT INTO "categoryVotes" ("UUID", "userID", "hashedIP", "category", "timeSubmitted") VALUES(?, ?, 'old-ip', 'intro', 0)`,
            ["vote-edge-category", getHash(userID)],
        );
        await db.prepare(
            "run",
            `INSERT INTO "categoryVotes" ("UUID", "category", "votes") VALUES('vote-edge-category-existing', 'outro', 2)`,
        );
    });

    it("returns 400 when required vote parameters are missing", async () => {
        const response = await client.post(endpoint, null, { params: { userID, type: 1 } });

        assert.strictEqual(response.status, 400);
    });

    it("ignores votes from an undersized private user ID", async () => {
        const UUID = "vote-edge-short-user-id";
        const minLengthStub = sinon.stub(config, "minUserIDLength").value(userIDBoundary);

        try {
            const response = await voteSegment("127.0.0.1" as IPAddress, UUID as SegmentUUID, "s".repeat(userIDBoundary - 1) as UserID, 1);
            const row = await privateDB.prepare("get", `SELECT "type" FROM "votes" WHERE "UUID" = ?`, [UUID]);

            assert.strictEqual(response.status, 200);
            assert.strictEqual(row, undefined);
        } finally {
            minLengthStub.restore();
        }
    });

    it("accepts UUID, userID, and type from the request body", async () => {
        const UUID = "vote-edge-body";
        const response = await client.post(endpoint, { UUID, userID: vipUserID, type: 1 });
        const row = await privateDB.prepare("get", `SELECT "type" FROM "votes" WHERE "UUID" = ? AND "userID" = ?`, [
            UUID,
            getHash(vipUserID + UUID),
        ]);

        assert.strictEqual(response.status, 200);
        assert.strictEqual(row.type, 1);
    });

    it("accepts a category vote from the request body", async () => {
        const UUID = "vote-edge-body-category";
        const response = await client.post(endpoint, { UUID, userID, category: "sponsor" });
        const row = await db.prepare("get", `SELECT "votes" FROM "categoryVotes" WHERE "UUID" = ? AND "category" = 'sponsor'`, [UUID]);

        assert.strictEqual(response.status, 200);
        assert.strictEqual(row.votes, 1);
    });

    it("accepts a private user ID exactly at the minimum length", async () => {
        const UUID = "vote-edge-min-user-id";
        const minLengthStub = sinon.stub(config, "minUserIDLength").value(userIDBoundary);

        try {
            const response = await voteSegment("127.0.0.1" as IPAddress, UUID as SegmentUUID, minimumLengthUserID as UserID, 1);
            const row = await privateDB.prepare("get", `SELECT "type" FROM "votes" WHERE "UUID" = ? AND "userID" = ?`, [
                UUID,
                getHash(minimumLengthUserID + UUID),
            ]);

            assert.strictEqual(response.status, 200);
            assert.strictEqual(row.type, 1);
        } finally {
            minLengthStub.restore();
        }
    });

    it("returns 429 while the same user vote is already locked", async () => {
        const UUID = "vote-edge-invalid-type";
        const lock = await acquireLock(`voteOnSponsorTime:${UUID}.${getHash(userID)}`);
        assert.strictEqual(lock.status, true);

        try {
            const response = await client.post(endpoint, null, { params: { UUID, userID, type: 1 } });
            assert.strictEqual(response.status, 429);
            assert.strictEqual(response.data, "Vote already in progress");
        } finally {
            if (lock.status) lock.unlock();
        }
    });

    it("returns 400 for an unrecognised vote type", async () => {
        const response = await client.post(endpoint, null, {
            params: { UUID: "vote-edge-invalid-type", userID, type: 999 },
        });

        assert.strictEqual(response.status, 400);
    });

    it("releases the vote lock when a pre-persistence lookup fails", async () => {
        const UUID = "vote-edge-precheck-error";
        const originalFind = VoteRepository.findSegmentForVote;
        const findStub = ImportMock.mockFunction(VoteRepository, "findSegmentForVote");
        findStub.callsFake((requestedUUID: SegmentUUID, connection) => {
            if (requestedUUID === UUID) throw new Error("segment lookup unavailable");
            return originalFind(requestedUUID, connection);
        });

        let failedStatus: number;
        try {
            failedStatus = (
                await client.post(endpoint, null, {
                    params: { UUID, userID: vipUserID, type: 1 },
                    validateStatus: () => true,
                })
            ).status;
        } finally {
            findStub.restore();
        }

        const retried = await client.post(endpoint, null, { params: { UUID, userID: vipUserID, type: 1 } });
        assert.strictEqual(failedStatus, 500);
        assert.strictEqual(retried.status, 200);
    });

    it("allows different users to vote on the same segment concurrently", async () => {
        const UUID = "vote-edge-concurrent-users";
        const originalFind = VoteRepository.findSegmentForVote;
        let releaseFirstLookup!: () => void;
        let markFirstLookupStarted!: () => void;
        const firstLookupGate = new Promise<void>((resolve) => {
            releaseFirstLookup = resolve;
        });
        const firstLookupStarted = new Promise<void>((resolve) => {
            markFirstLookupStarted = resolve;
        });
        let heldFirstLookup = false;
        const findStub = ImportMock.mockFunction(VoteRepository, "findSegmentForVote");
        findStub.callsFake(async (requestedUUID: SegmentUUID, connection) => {
            if (!heldFirstLookup && requestedUUID === UUID) {
                heldFirstLookup = true;
                markFirstLookupStarted();
                await firstLookupGate;
            }
            return originalFind(requestedUUID, connection);
        });

        let responses;
        try {
            const firstResponse = client.post(endpoint, null, { params: { UUID, userID: vipUserID, type: 1 } });
            await firstLookupStarted;
            const secondResponse = await client.post(endpoint, null, { params: { UUID, userID: secondVipUserID, type: 1 } });
            releaseFirstLookup();
            responses = [await firstResponse, secondResponse];
        } finally {
            releaseFirstLookup();
            findStub.restore();
        }
        const segment = await db.prepare("get", 'SELECT "votes" FROM "sponsorTimes" WHERE "UUID" = ?', [UUID]);
        const privateVotes = await privateDB.prepare("get", 'SELECT count(*) AS "count" FROM "votes" WHERE "UUID" = ?', [UUID]);

        assert.deepStrictEqual(
            responses.map((response) => response.status),
            [200, 200],
        );
        assert.strictEqual(segment.votes, 12);
        assert.strictEqual(privateVotes.count, 2);
    });

    for (const type of ["1abc", "1.0", 1.9]) {
        it(`returns 400 for a non-integer vote type ${type}`, async () => {
            const response = await client.post(endpoint, null, {
                params: { UUID: "vote-edge-invalid-type", userID, type },
            });

            assert.strictEqual(response.status, 400);
        });
    }

    it("returns 400 when type and category are both supplied", async () => {
        const response = await client.post(endpoint, null, {
            params: { UUID: "vote-edge-invalid-type", userID, type: 1, category: "sponsor" },
        });

        assert.strictEqual(response.status, 400);
    });

    it("returns 400 for an unknown vote parameter", async () => {
        const response = await client.post(endpoint, null, {
            params: { UUID: "vote-edge-body", userID, type: 1, unknownField: "value" },
        });

        assert.strictEqual(response.status, 400);
    });

    it("rejects type and category together in the vote service", async () => {
        const response = await voteSegment(
            "127.0.0.1" as IPAddress,
            "vote-edge-invalid-type" as SegmentUUID,
            userID as UserID,
            1,
            "sponsor" as Category,
        );

        assert.strictEqual(response.status, 400);
    });

    it("returns 404 when a normal vote targets an unknown UUID", async () => {
        const response = await client.post(endpoint, null, {
            params: { UUID: "vote-edge-unknown-uuid", userID, type: 1 },
        });

        assert.strictEqual(response.status, 404);
    });

    it("ignores a repeated category vote from the same user", async () => {
        const response = await client.post(endpoint, null, {
            params: { UUID: "vote-edge-category", userID, category: "intro" },
        });

        assert.strictEqual(response.status, 200);
    });

    it("increments an existing public category vote", async () => {
        const response = await client.post(endpoint, null, {
            params: { UUID: "vote-edge-category-existing", userID: vipUserID, category: "outro" },
        });
        const row = await db.prepare(
            "get",
            `SELECT "votes" FROM "categoryVotes" WHERE "UUID" = 'vote-edge-category-existing' AND "category" = 'outro'`,
        );

        assert.strictEqual(response.status, 200);
        assert.strictEqual(row.votes, 502);
    });

    it("uses the VIP baseline for the original submitter's category vote", async () => {
        const UUID = "vote-edge-vip-submitter-category";
        const response = await client.post(endpoint, null, {
            params: { UUID, userID, category: "sponsor" },
        });
        const rows = await db.prepare("all", `SELECT "category", "votes" FROM "categoryVotes" WHERE "UUID" = ? ORDER BY "category"`, [
            UUID,
        ]);
        const segment = await db.prepare("get", `SELECT "category" FROM "sponsorTimes" WHERE "UUID" = ?`, [UUID]);

        assert.strictEqual(response.status, 200);
        assert.deepStrictEqual(rows, [
            { category: "intro", votes: 10000 },
            { category: "sponsor", votes: 1 },
        ]);
        assert.strictEqual(segment.category, "intro");
    });

    it("keeps segment visibility unchanged when duration lookup is unavailable", async () => {
        const UUID = "vote-duration-unavailable";
        const response = await client.post(endpoint, null, {
            params: { UUID, userID: vipUserID, type: 0 },
        });
        await new Promise((resolve) => setImmediate(resolve));
        const row = await db.prepare("get", `SELECT "hidden" FROM "sponsorTimes" WHERE "UUID" = ?`, [UUID]);

        assert.strictEqual(response.status, 200);
        assert.strictEqual(row.hidden, 0);
    });

    it("changes category exactly when the normal-user vote gap reaches its threshold", async () => {
        const UUID = "vote-edge-category-threshold";

        for (const voter of ["category-threshold-voter-1", "category-threshold-voter-2"]) {
            const response = await client.post(endpoint, null, {
                params: { UUID, userID: voter, category: "sponsor" },
            });
            const segment = await db.prepare("get", `SELECT "category" FROM "sponsorTimes" WHERE "UUID" = ?`, [UUID]);

            assert.strictEqual(response.status, 200);
            assert.strictEqual(segment.category, "intro");
        }

        const response = await client.post(endpoint, null, {
            params: { UUID, userID: "category-threshold-voter-3", category: "sponsor" },
        });
        const segment = await db.prepare("get", `SELECT "category" FROM "sponsorTimes" WHERE "UUID" = ?`, [UUID]);
        const categoryVotes = await db.prepare("get", `SELECT "votes" FROM "categoryVotes" WHERE "UUID" = ? AND "category" = 'sponsor'`, [
            UUID,
        ]);

        assert.strictEqual(response.status, 200);
        assert.strictEqual(categoryVotes.votes, 3);
        assert.strictEqual(segment.category, "sponsor");
    });

    it("rounds an odd submission vote count up when calculating the category threshold", async () => {
        const UUID = "vote-edge-category-odd-threshold";

        for (const voter of ["category-odd-voter-1", "category-odd-voter-2", "category-odd-voter-3"]) {
            const response = await client.post(endpoint, null, {
                params: { UUID, userID: voter, category: "sponsor" },
            });
            assert.strictEqual(response.status, 200);
        }
        const beforeThreshold = await db.prepare("get", `SELECT "category" FROM "sponsorTimes" WHERE "UUID" = ?`, [UUID]);

        const response = await client.post(endpoint, null, {
            params: { UUID, userID: "category-odd-voter-4", category: "sponsor" },
        });
        const atThreshold = await db.prepare("get", `SELECT "category" FROM "sponsorTimes" WHERE "UUID" = ?`, [UUID]);

        assert.strictEqual(beforeThreshold.category, "intro");
        assert.strictEqual(response.status, 200);
        assert.strictEqual(atThreshold.category, "sponsor");
    });

    it("rejects a valid category that is incompatible with the segment action type", async () => {
        const UUID = "vote-edge-category-incompatible";
        const response = await client.post(endpoint, null, {
            params: { UUID, userID, category: "poi_highlight" },
        });
        const segment = await db.prepare("get", `SELECT "category" FROM "sponsorTimes" WHERE "UUID" = ?`, [UUID]);
        const categoryVotes = await db.prepare("all", `SELECT * FROM "categoryVotes" WHERE "UUID" = ?`, [UUID]);

        assert.strictEqual(response.status, 400);
        assert.strictEqual(segment.category, "intro");
        assert.deepStrictEqual(categoryVotes, []);
    });

    for (const storedType of [20, -3]) {
        it(`replaces currently generated stored vote type ${storedType} with the new vote`, async () => {
            const UUID = `vote-edge-stored-type-${storedType}`;
            const response = await client.post(endpoint, null, { params: { UUID, userID: vipUserID, type: 1 } });
            const row = await privateDB.prepare("get", `SELECT "type" FROM "votes" WHERE "UUID" = ? AND "userID" = ?`, [
                UUID,
                getHash(vipUserID + UUID),
            ]);

            assert.strictEqual(response.status, 200);
            assert.strictEqual(row.type, 1);
        });
    }

    it("returns a JSON 500 response when vote persistence fails", async () => {
        const prepareStub = sinon.stub(VoteRepository, "findExistingVote").rejects(new Error("private vote database unavailable"));

        try {
            const response = await client.post(endpoint, null, {
                params: { UUID: "vote-edge-db-error", userID: vipUserID, type: 1 },
                validateStatus: () => true,
            });

            assert.strictEqual(response.status, 500);
            assert.deepStrictEqual(response.data, { error: "Internal error creating segment vote" });
        } finally {
            prepareStub.restore();
        }
    });
});
