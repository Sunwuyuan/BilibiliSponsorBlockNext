import assert from "assert";
import sinon from "sinon";
import { db } from "../../src/databases/databases";
import * as VIP from "../../src/service/VIPUserService";
import { getSegmentsByHash } from "../../src/service/segment/segmentCache";
import { client } from "../utils/httpClient";
import { videoID, userID, prefix, service, insert, useMultiPartFixture } from "../utils/multiPartSegments";

describe("multiPartShift", () => {
    useMultiPartFixture();

    it("requires cid before shifting multiple pages and invalidates the changed page", async () => {
        await insert("multipart-shift-1", "1", 100, 1);
        await insert("multipart-shift-2", "2", 200, 2);
        const vip = sinon.stub(VIP, "isUserVIP").resolves(true);
        try {
            await getSegmentsByHash(prefix, service);
            const request = { videoID, userID, startTime: 0, endTime: 5 };
            assert.strictEqual((await client.post("/api/segmentShift", request)).status, 400);
            assert.strictEqual((await client.post("/api/segmentShift", { ...request, cid: "2" })).status, 200);
            const rows = await getSegmentsByHash(prefix, service);
            assert.strictEqual(rows.find((row) => row.cid === "1").startTime, 10);
            assert.strictEqual(rows.find((row) => row.cid === "2").startTime, 5);
        } finally {
            vip.restore();
        }
    });

    it("invalidates cache after a partially failed shift", async () => {
        await insert("multipart-shift-first", "1", 100, 1);
        await insert("multipart-shift-second", "1", 100, 2);
        await getSegmentsByHash(prefix, service);
        const vip = sinon.stub(VIP, "isUserVIP").resolves(true);
        const writes = sinon.stub(db, "prepare").callThrough();
        writes.onThirdCall().rejects(new Error("second shift write failed"));
        try {
            const result = await client.post(
                "/api/segmentShift",
                { videoID, userID, cid: "1", startTime: 0, endTime: 5 },
                { validateStatus: () => true },
            );
            assert.strictEqual(result.status, 500);
        } finally {
            writes.restore();
            vip.restore();
        }
        const segments = await getSegmentsByHash(prefix, service);
        assert.deepStrictEqual(
            segments.map((segment) => segment.startTime).sort((a, b) => a - b),
            [5, 10],
        );
    });
});
