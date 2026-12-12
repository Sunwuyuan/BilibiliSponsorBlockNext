import assert from "assert";
import sinon from "sinon";
import { config } from "../../src/config";
import { resolveCategories } from "../../src/config/categoryDefinitions";
import { db } from "../../src/databases/databases";
import { ActionType } from "../../src/types/segments.model";
import { getHash } from "../../src/utils/HashCacheUtil";
import { client } from "../utils/httpClient";
import { postSkipSegmentJSON } from "../utils/postSkipSegments";

describe("configured category workflows", () => {
    const sandbox = sinon.createSandbox();
    const vipUserID = "category-registry-vip";
    const customCategory = "custom_warning";

    const submit = (videoID: string, category: string, actionType = "mute", startTime = 10) =>
        postSkipSegmentJSON({
            videoID,
            cid: "1",
            userID: `category-registry-${videoID}`,
            segments: [{ category, actionType, segment: [startTime, startTime + 5] }],
        });
    const query = (videoID: string) => client.get("/api/skipSegments", { params: { videoID } });
    const stats = (videoID: string) =>
        client.get("/api/userStats", {
            params: { userID: `category-registry-${videoID}`, fetchCategoryStats: true, fetchActionTypeStats: true },
        });

    before(async () => {
        await db.prepare("run", 'INSERT INTO "vipUsers" ("userID") VALUES (?)', [getHash(vipUserID)]);
    });
    beforeEach(() => {
        sandbox.stub(config, "categories").value(resolveCategories({ categories: { [customCategory]: { actions: ["mute"] } } }));
    });
    afterEach(() => sandbox.restore());

    it("submits and fetches jumpscares by video and hash without explicit category parameters", async () => {
        const videoID = "category-jumpscare-workflow";
        assert.strictEqual((await submit(videoID, "jumpscare", "skip")).status, 400);
        const submission = await submit(videoID, "jumpscare");
        assert.strictEqual(submission.status, 200);
        const direct = await query(videoID);
        assert.strictEqual(direct.data.length, 1);
        assert.strictEqual(direct.data[0].category, "jumpscare");
        assert.strictEqual(direct.data[0].actionType, "mute");
        const hash = await client.get(`/api/skipSegments/${getHash(videoID, 1).slice(0, 4)}`);
        assert.strictEqual(hash.status, 200);
        assert.deepStrictEqual(hash.data.find((entry: { videoID: string }) => entry.videoID === videoID).segments, direct.data);
        assert.strictEqual((await stats(videoID)).data.categoryCount.jumpscare, 1);
    });

    it("handles configured custom categories in submission, query, search and statistics", async () => {
        const videoID = "category-custom-workflow";
        assert.strictEqual((await submit(videoID, customCategory)).status, 200);
        assert.strictEqual((await query(videoID)).data[0].category, customCategory);
        const search = await client.get("/api/searchSegments", {
            params: { videoID, categories: JSON.stringify([customCategory]), actionTypes: '["mute"]' },
        });
        assert.strictEqual(search.status, 200);
        assert.strictEqual(search.data.segments[0].category, customCategory);
        const summary = (await stats(videoID)).data;
        assert.strictEqual(summary.categoryCount[customCategory], 1);
        assert.strictEqual(summary.actionTypeCount.mute, 1);
    });

    it("retains disabled category statistics while rejecting new submissions and excluding playback queries", async () => {
        const videoID = "category-disabled-workflow";
        assert.strictEqual((await submit(videoID, customCategory)).status, 200);
        assert.strictEqual((await submit(videoID, "sponsor", "skip")).status, 200);
        config.categories[customCategory].enabled = false;
        assert.deepStrictEqual(
            (await query(videoID)).data.map((segment: { category: string }) => segment.category),
            ["sponsor"],
        );
        assert.strictEqual((await submit(videoID, customCategory, "mute", 20)).status, 400);
        const explicit = await client.get("/api/skipSegments", { params: { videoID, categories: JSON.stringify([customCategory]) } });
        assert.strictEqual(explicit.status, 400);
        assert.strictEqual((await stats(videoID)).data.categoryCount[customCategory], 1);
    });

    it("uses configured actions when reading stored records", async () => {
        const videoID = "category-action-override-workflow";
        assert.strictEqual((await submit(videoID, customCategory)).status, 200);
        config.categories[customCategory].actions = [ActionType.Skip];
        assert.deepStrictEqual((await query(videoID)).data, []);
    });

    it("refreshes cached selections and conditional requests after category configuration changes", async () => {
        sandbox.stub(config, "useCacheForSegmentGroups").value(true);
        const videoID = "category-cache-config-workflow";
        assert.strictEqual((await submit(videoID, customCategory)).status, 200);
        const before = await query(videoID);
        const headers = { "If-None-Match": before.headers.etag };
        assert.strictEqual((await client.get("/api/skipSegments", { params: { videoID }, headers })).status, 304);
        config.categories[customCategory].actions = [ActionType.Skip];
        const after = await client.get("/api/skipSegments", { params: { videoID }, headers });
        assert.strictEqual(after.status, 200);
        assert.deepStrictEqual(after.data, []);
    });

    it("reselects cached full-video labels after a priority override or disabling a category", async () => {
        const videoID = "category-label-config-workflow";
        assert.strictEqual((await submit(videoID, "sponsor", "full", 0)).status, 400);
        const fullSegments = ["sponsor", "selfpromo"].map((category) => ({ category, actionType: "full", segment: [0, 0] }));
        const submission = await postSkipSegmentJSON({ videoID, cid: "1", userID: `category-registry-${videoID}`, segments: fullSegments });
        assert.strictEqual(submission.status, 200);
        const endpoint = `/api/videoLabels/${getHash(videoID, 1).slice(0, 4)}`;
        const before = await client.get(endpoint);
        const findLabels = (data: { videoID: string; segments: { category: string }[] }[]) =>
            data.find((entry) => entry.videoID === videoID).segments;
        assert.strictEqual(findLabels(before.data)[0].category, "sponsor");
        config.categories.selfpromo.fullVideoPriority = 0;
        config.categories.sponsor.fullVideoPriority = 1;
        const reordered = await client.get(endpoint, { headers: { "If-None-Match": before.headers.etag } });
        assert.strictEqual(reordered.status, 200);
        assert.strictEqual(findLabels(reordered.data)[0].category, "selfpromo");
        config.categories.selfpromo.enabled = false;
        const disabled = await client.get(endpoint);
        assert.strictEqual(findLabels(disabled.data)[0].category, "sponsor");
    });

    it("uses configured actions for category voting and locks", async () => {
        const videoID = "category-vote-lock-workflow";
        const submission = await submit(videoID, "intro");
        assert.strictEqual(submission.status, 200);
        const vote = await client.post("/api/voteOnSponsorTime", null, {
            params: { UUID: submission.data[0].UUID, userID: vipUserID, category: customCategory },
        });
        assert.strictEqual(vote.status, 200);
        assert.strictEqual((await query(videoID)).data[0].category, customCategory);
        const lock = await client.post("/api/lockCategories", {
            videoID,
            userID: vipUserID,
            categories: [customCategory],
            actionTypes: ["skip", "mute"],
        });
        assert.strictEqual(lock.status, 200);
        assert.deepStrictEqual(lock.data.submittedValues, [{ category: customCategory, actionType: "mute" }]);
        assert.strictEqual((await submit(videoID, customCategory, "mute", 20)).status, 403);
    });
});
