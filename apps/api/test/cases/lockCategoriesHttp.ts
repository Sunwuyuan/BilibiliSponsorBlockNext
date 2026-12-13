import assert from "assert";
import { client } from "../utils/httpClient";
import { db } from "../../src/databases/databases";
import { UserID } from "../../src/types/user.model";
import { Category, VideoID } from "../../src/types/segments.model";
import { insertVipUser } from "../utils/queryGen";
import { genUser } from "../utils/genUser";
import { genRandomValue } from "../utils/getRandom";
import sinon from "sinon";

interface LockCategory {
    category: Category;
    reason: string;
    videoID: VideoID;
    userID: UserID;
}
const endpoint = "/api/lockCategories";
const lockUser = genUser("lockCategoriesHttp", "vip");
const checkLockCategories = (videoID: string): Promise<LockCategory[]> =>
    db.prepare("all", 'SELECT * FROM "lockCategories"  WHERE "videoID" = ?', [videoID]);

const goodResponse = (): any => ({
    videoID: "test-videoid",
    userID: "not-vip-test-userid",
    categories: ["sponsor"],
    actionTypes: ["skip"],
});

const errTest = (method = "POST", override: any): Promise<void> => {
    const data = { ...goodResponse(), ...override };
    return client(endpoint, { method, data }).then((res) => assert.strictEqual(res.status, 400));
};

const statusTest = (method = "POST", data: any, status: number): Promise<void> =>
    client(endpoint, { method, data }).then((res) => assert.strictEqual(res.status, status));

describe("POST lockCategories HTTP submitting", () => {
    before(async () => {
        await insertVipUser(db, lockUser);
    });

    it("should be able to add poi type category by type poi", () => {
        const videoID = genRandomValue("video", "lockCategoriesHttp");
        const json = {
            videoID,
            userID: lockUser.privID,
            categories: ["poi_highlight"],
            actionTypes: ["poi"],
        };
        return statusTest("POST", json, 200)
            .then(() => checkLockCategories(videoID))
            .then((result) => {
                assert.strictEqual(result.length, 1);
                assert.strictEqual(result[0].category, "poi_highlight");
            });
    });

    it("Should not add lock of invalid type", () => {
        const videoID = genRandomValue("video", "lockCategoriesHttp");
        const json = {
            videoID,
            userID: lockUser.privID,
            categories: ["future_unused_invalid_type"],
            actionTypes: ["skip"],
        };
        return statusTest("POST", json, 200)
            .then(() => checkLockCategories(videoID))
            .then((result) => assert.strictEqual(result.length, 0));
    });

    it("creates and edits a video-wide lock independently of an existing part lock", async () => {
        const videoID = genRandomValue("video", "part-lock");
        await db.prepare(
            "run",
            `INSERT INTO "lockCategories" ("videoID", "userID", cid, category, reason) VALUES (?, ?, '1', 'sponsor', 'part')`,
            [videoID, lockUser.pubID],
        );
        for (const reason of ["global", "updated"]) {
            const response = await client.post(endpoint, { ...goodResponse(), videoID, userID: lockUser.privID, reason });
            assert.strictEqual(response.status, 200);
            assert.deepStrictEqual(
                await db.prepare("all", `SELECT cid, reason FROM "lockCategories" WHERE "videoID" = ? ORDER BY cid`, [videoID]),
                [
                    { cid: "", reason },
                    { cid: "1", reason: "part" },
                ],
            );
        }
    });
});

describe("DELETE lockCategories 403/400 tests", () => {
    it("Should return 400 for no data", () => statusTest("DELETE", {}, 400));
    it("Should return 400 for no data", () => statusTest("POST", {}, 400));

    it("Should return 400 for no categories", () => {
        const json: any = {
            videoID: "test",
            userID: "test",
            categories: [],
        };
        return statusTest("DELETE", json, 400);
    });

    it("Should return 400 for no userID", () => {
        const json: any = {
            videoID: "test",
            userID: null,
            categories: ["sponsor"],
        };
        return statusTest("POST", json, 400);
    });

    it("Should return 400 for no videoID", () => {
        const json: any = {
            videoID: null,
            userID: "test",
            categories: ["sponsor"],
        };
        return statusTest("POST", json, 400);
    });

    it("Should return 400 for invalid category array", () => {
        const json = {
            videoID: "test",
            userID: "test",
            categories: {},
        };
        return statusTest("POST", json, 400);
    });

    it("Should return 400 for an explicitly empty actionTypes array", () => {
        return statusTest(
            "DELETE",
            {
                ...goodResponse(),
                actionTypes: [],
            },
            400,
        );
    });

    it("does not expose the retired noSegments alias", async () => {
        const postResponse = await client.post("/api/noSegments", goodResponse());
        const deleteResponse = await client.delete("/api/noSegments", { data: goodResponse() });

        assert.strictEqual(postResponse.status, 404);
        assert.strictEqual(deleteResponse.status, 404);
    });
});

describe("manual DELETE/POST lockCategories 400 tests", () => {
    it("DELETE Should return 400 for no data", () => statusTest("DELETE", {}, 400));
    it("POST Should return 400 for no data", () => statusTest("POST", {}, 400));

    it("DELETE Should return 400 for bad format categories", () => errTest("DELETE", { categories: "sponsor" }));
    it("POST Should return 400 for bad format categories", () => errTest("POST", { categories: "sponsor" }));

    it("DELETE Should return 403 if user is not VIP", () => statusTest("DELETE", goodResponse(), 403));
    it("POST Should return 403 if user is not VIP", () => statusTest("POST", goodResponse(), 403));

    it("DELETE Should return 500 if deleting the lock fails", async () => {
        const originalPrepare = db.prepare.bind(db);
        const prepareStub = sinon.stub(db, "prepare").callsFake((mode: any, query: any, params: any, options: any) => {
            if (mode === "run" && query.includes('DELETE FROM "lockCategories"')) {
                throw new Error("lock database unavailable");
            }
            return originalPrepare(mode, query, params, options);
        });

        try {
            const response = await client.delete(endpoint, {
                data: {
                    ...goodResponse(),
                    userID: lockUser.privID,
                },
                validateStatus: () => true,
            });
            assert.strictEqual(response.status, 500);
        } finally {
            prepareStub.restore();
        }
    });

    it("DELETE Should default to skip and mute when actionTypes is omitted", async () => {
        const videoID = genRandomValue("video", "delete-default-action-types");
        const insert = `INSERT INTO "lockCategories" ("videoID", "userID", "service", "category", "actionType", "reason")
            VALUES (?, 'lock-test-user', 'YouTube', 'sponsor', ?, '')`;
        for (const actionType of ["skip", "mute", "full"]) {
            await db.prepare("run", insert, [videoID, actionType]);
        }

        const response = await client.delete(endpoint, {
            data: {
                videoID,
                userID: lockUser.privID,
                categories: ["sponsor"],
            },
        });
        const remaining = await db.prepare("all", 'SELECT "actionType" FROM "lockCategories" WHERE "videoID" = ? ORDER BY "actionType"', [
            videoID,
        ]);

        assert.strictEqual(response.status, 200);
        assert.deepStrictEqual(remaining, [{ actionType: "full" }]);
    });
});

describe("array of DELETE/POST lockCategories 400 tests", () => {
    for (const key of ["videoID", "userID", "categories"]) {
        for (const method of ["DELETE", "POST"]) {
            it(`${method} - Should return 400 for invalid ${key}`, () => errTest(method, { [key]: null }));
        }
    }
});
