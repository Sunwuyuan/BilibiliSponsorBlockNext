/** @jest-environment node */
import type { NewVideoID } from "../src/types";

describe("submitVote background request", () => {
    let resolveReady: () => void;
    let mockConfig: {
        ready: Promise<void>;
        config: { userID?: string } | null;
    };
    let callAPI: jest.Mock;
    let getVideoIDHash: jest.Mock;
    let deleteSegmentsCache: jest.Mock;
    let deleteVideoLabelCache: jest.Mock;
    let submitVote: (
        type?: number | null,
        UUID?: string,
        category?: string,
        videoID?: NewVideoID,
    ) => Promise<{
        successType: number;
        statusCode?: number;
        responseText: string;
    }>;

    beforeEach(async () => {
        jest.resetModules();

        const readyPromise = new Promise<void>((resolve) => {
            resolveReady = resolve;
        });
        mockConfig = {
            ready: readyPromise,
            config: null,
        };
        callAPI = jest.fn();
        getVideoIDHash = jest.fn(async (bvId: string) => `abcd1234_${bvId}`);
        deleteSegmentsCache = jest.fn(async () => undefined);
        deleteVideoLabelCache = jest.fn(async () => undefined);

        jest.doMock("../src/config", () => ({
            __esModule: true,
            default: mockConfig,
        }));
        jest.doMock("../src/requests/background-request-proxy", () => ({
            callAPI,
        }));
        jest.doMock("../src/requests/background/backgroundCache", () => ({
            segmentsCache: { delete: deleteSegmentsCache },
            videoLabelCache: { delete: deleteVideoLabelCache },
        }));
        jest.doMock("../src/utils/hash", () => ({
            getVideoIDHash,
        }));
        jest.doMock("../src/utils/setup", () => ({
            generateUserID: jest.fn(() => "generated-user-id"),
        }));

        ({ submitVote } = await import("../src/requests/background/voteRequest"));
    });

    test("waits for Config.ready before accessing Config.config.userID on cold start", async () => {
        callAPI.mockResolvedValue({ ok: true, status: 200, responseText: "" });

        const pending = submitVote(1, "seg-uuid-1", undefined, "BV1xx411c7mD+12345" as NewVideoID);
        await Promise.resolve();
        expect(callAPI).not.toHaveBeenCalled();

        mockConfig.config = { userID: "loaded-user-id" };
        resolveReady();

        const result = await pending;
        expect(result).toEqual({ successType: 1, responseText: "" });
        expect(callAPI).toHaveBeenCalledWith(
            "POST",
            "/api/voteOnSponsorTime?UUID=seg-uuid-1&userID=loaded-user-id&type=1",
        );
    });

    test("uses category when type is null and URL-encodes query parameters", async () => {
        mockConfig.config = { userID: "user+1&admin=1" };
        resolveReady();
        callAPI.mockResolvedValue({ ok: true, status: 200, responseText: "OK" });

        const result = await submitVote(null, "uuid+a&b", "self promo/extra");

        expect(result).toEqual({ successType: 1, responseText: "OK" });
        const [, endpoint] = callAPI.mock.calls[0] as [string, string];
        expect(endpoint).not.toContain("type=null");
        const parsed = new URL(`https://example.test${endpoint}`);
        expect(parsed.pathname).toBe("/api/voteOnSponsorTime");
        expect(parsed.searchParams.get("UUID")).toBe("uuid+a&b");
        expect(parsed.searchParams.get("userID")).toBe("user+1&admin=1");
        expect(parsed.searchParams.get("type")).toBeNull();
        expect(parsed.searchParams.get("category")).toBe("self promo/extra");
    });

    test("invalidates both segment and label caches for the bvId hash prefix only on ok responses", async () => {
        mockConfig.config = { userID: "user-1" };
        resolveReady();

        callAPI.mockResolvedValueOnce({ ok: true, status: 200, responseText: "" });
        await submitVote(0, "seg-1", undefined, "BV1abc123456+987654" as NewVideoID);
        expect(getVideoIDHash).toHaveBeenCalledWith("BV1abc123456");
        expect(deleteSegmentsCache).toHaveBeenCalledWith("abcd");
        expect(deleteVideoLabelCache).toHaveBeenCalledWith("abcd");

        deleteSegmentsCache.mockClear();
        deleteVideoLabelCache.mockClear();

        callAPI.mockResolvedValueOnce({ ok: false, status: 405, responseText: "Duplicate vote" });
        const duplicateResult = await submitVote(0, "seg-1", undefined, "BV1abc123456+987654" as NewVideoID);
        expect(duplicateResult).toEqual({ successType: 0, statusCode: 405, responseText: "Duplicate vote" });
        expect(deleteSegmentsCache).not.toHaveBeenCalled();
        expect(deleteVideoLabelCache).not.toHaveBeenCalled();

        callAPI.mockResolvedValueOnce({ ok: false, status: 500, responseText: "Server error" });
        const errorResult = await submitVote(0, "seg-1", undefined, "BV1abc123456+987654" as NewVideoID);
        expect(errorResult).toEqual({ successType: -1, statusCode: 500, responseText: "Server error" });
        expect(deleteSegmentsCache).not.toHaveBeenCalled();
        expect(deleteVideoLabelCache).not.toHaveBeenCalled();
    });

    test("returns structured error when callAPI rejects", async () => {
        const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
        try {
            mockConfig.config = { userID: "user-1" };
            resolveReady();
            callAPI.mockRejectedValue(new Error("network down"));

            const result = await submitVote(1, "seg-1");
            expect(result).toEqual({ successType: -1, statusCode: -1, responseText: "" });
        } finally {
            errorSpy.mockRestore();
        }
    });
});
