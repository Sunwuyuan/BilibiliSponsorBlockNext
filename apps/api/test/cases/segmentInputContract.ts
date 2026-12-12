import assert from "assert";
import { db, privateDB } from "../../src/databases/databases";
import { getHash } from "../../src/utils/HashCacheUtil";
import { client } from "../utils/httpClient";
import { postSkipSegmentJSON } from "../utils/postSkipSegments";

describe("segment input contract", () => {
    const submitUserID = "segment-input-contract-user";
    const validSegments = [{ segment: [10, 20], category: "sponsor" }];

    const queryEndpoints = [
        {
            name: "direct query",
            url: "/api/skipSegments",
            baseParams: { videoID: "segment-input-contract-query" },
        },
        {
            name: "hash query",
            url: `/api/skipSegments/${getHash("segment-input-contract-query", 1).substring(0, 4)}`,
            baseParams: {},
        },
    ];

    it("rejects duplicate segments within one request without writing either database", async () => {
        const videoID = "same-request-duplicate-segments";
        const response = await postSkipSegmentJSON({
            videoID,
            cid: "1",
            userID: submitUserID,
            segments: [validSegments[0], { ...validSegments[0], segment: [...validSegments[0].segment] }],
        });
        const publicRow = await db.prepare("get", 'SELECT count(*) AS "count" FROM "sponsorTimes" WHERE "videoID" = ?', [videoID]);
        const privateRow = await privateDB.prepare("get", 'SELECT count(*) AS "count" FROM "sponsorTimes" WHERE "videoID" = ?', [videoID]);

        assert.strictEqual(response.status, 400);
        assert.strictEqual(publicRow.count, 0);
        assert.strictEqual(privateRow.count, 0);
    });

    for (const [field, queryValue, bodyValue] of [
        ["videoID", "query-video", "body-video"],
        ["cid", "1", "2"],
        ["userID", "query-user", "body-user"],
        ["videoDuration", "4980", 4979],
        ["userAgent", "query-agent", "body-agent"],
    ] as const) {
        it(`rejects conflicting ${field} values in query and body`, async () => {
            const body = {
                videoID: `body-conflict-${field}`,
                cid: "1",
                userID: submitUserID,
                service: "YouTube",
                videoDuration: 4980,
                userAgent: "body-agent",
                segments: validSegments,
                [field]: bodyValue,
            };
            const response = await client.post("/api/skipSegments", body, {
                params: { [field]: queryValue },
            });

            assert.strictEqual(response.status, 400);
        });
    }

    it("accepts matching scalar values supplied in both query and body", async () => {
        const videoID = "matching-query-body-fields";
        const shared = {
            videoID,
            cid: "1",
            userID: submitUserID,
            service: "YouTube",
            videoDuration: 4980,
            userAgent: "matching-agent",
        };
        const response = await client.post("/api/skipSegments", { ...shared, segments: validSegments }, { params: shared });

        assert.strictEqual(response.status, 200);
    });

    it("ignores service values and always writes YouTube", async () => {
        const videoID = "single-service-submission";
        const response = await client.post(
            "/api/skipSegments",
            {
                videoID,
                cid: "1",
                userID: submitUserID,
                service: "body-service-is-ignored",
                segments: validSegments,
            },
            { params: { service: "query-service-is-also-ignored" } },
        );
        const row = await db.prepare("get", 'SELECT "service" FROM "sponsorTimes" WHERE "videoID" = ?', [videoID]);

        assert.strictEqual(response.status, 200);
        assert.strictEqual(row.service, "YouTube");
    });

    it("supports padding submissions and queries in the test contract", async () => {
        const videoID = "padding-category-contract";
        const submission = await postSkipSegmentJSON({
            videoID,
            cid: "1",
            userID: submitUserID,
            segments: [{ segment: [10, 20], category: "padding", actionType: "skip" }],
        });
        const query = await client.get("/api/skipSegments", {
            params: { videoID, category: "padding", actionType: "skip" },
        });

        assert.strictEqual(submission.status, 200);
        assert.strictEqual(query.status, 200);
        assert.deepStrictEqual(
            query.data.map((segment: { category: string }) => segment.category),
            ["padding"],
        );
    });

    it("rejects unknown submission parameters", async () => {
        const response = await client.post("/api/skipSegments", {
            videoID: "unknown-submission-parameter",
            cid: "1",
            userID: submitUserID,
            segments: validSegments,
            unknownField: true,
        });

        assert.strictEqual(response.status, 400);
    });

    for (const endpoint of queryEndpoints) {
        for (const [parameter, value] of [
            ["categories", JSON.stringify(["sponsor", 1])],
            ["actionTypes", JSON.stringify(["skip", 1])],
        ] as const) {
            it(`returns 400 for mixed valid and invalid ${parameter} in a ${endpoint.name}`, async () => {
                const response = await client.get(endpoint.url, {
                    params: { ...endpoint.baseParams, [parameter]: value },
                });

                assert.strictEqual(response.status, 400);
            });
        }

        for (const [parameter, value] of [
            ["categories", JSON.stringify(["sponsor", "unknown_category"])],
            ["actionTypes", JSON.stringify(["skip", "unknown_action"])],
        ] as const) {
            it(`returns 400 when ${parameter} mixes valid and unknown values in a ${endpoint.name}`, async () => {
                const response = await client.get(endpoint.url, {
                    params: { ...endpoint.baseParams, [parameter]: value },
                });

                assert.strictEqual(response.status, 400);
            });
        }

        for (const [parameter, value] of [
            ["category", "unknown_category"],
            ["actionType", "unknown_action"],
        ] as const) {
            it(`returns 400 for an unknown ${parameter} in a ${endpoint.name}`, async () => {
                const response = await client.get(endpoint.url, {
                    params: { ...endpoint.baseParams, [parameter]: value },
                });

                assert.strictEqual(response.status, 400);
            });
        }

        for (const params of [
            { category: "sponsor", categories: '["sponsor"]' },
            { actionType: "skip", actionTypes: '["skip"]' },
        ]) {
            it(`rejects conflicting singular and plural parameters in a ${endpoint.name}`, async () => {
                const response = await client.get(endpoint.url, {
                    params: { ...endpoint.baseParams, ...params },
                });

                assert.strictEqual(response.status, 400);
            });
        }

        for (const parameter of ["requiredSegment", "requiredSegments"] as const) {
            it(`rejects removed ${parameter} in a ${endpoint.name}`, async () => {
                const response = await client.get(endpoint.url, {
                    params: { ...endpoint.baseParams, [parameter]: "legacy-value" },
                });

                assert.strictEqual(response.status, 400);
            });
        }
    }

    for (const cid of ["1.5", "not-an-integer", "1e2", "0", "01"]) {
        it(`returns 400 for non-canonical cid ${cid} in a direct query`, async () => {
            const response = await client.get("/api/skipSegments", {
                params: { videoID: "segment-input-contract-query", cid },
            });

            assert.strictEqual(response.status, 400);
        });
    }
});
