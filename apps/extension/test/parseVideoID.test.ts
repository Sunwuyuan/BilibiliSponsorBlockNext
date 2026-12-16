/**
 * @jest-environment jsdom
 */

describe("parseVideoID player manifest fallback", () => {
    beforeEach(() => {
        jest.resetModules();
        jest.doMock("../src/utils/constants", () => ({
            BILI_DOMAINS: ["m.bilibili.com", "www.bilibili.com", "t.bilibili.com", "live.bilibili.com"],
        }));
    });

    test("getVideoIDFromPlayerManifest returns null when player manifest is unavailable", async () => {
        jest.doMock("../src/utils/injectedScriptMessageUtils", () => ({
            getBvidFromAidFromWindow: jest.fn(),
            getCidFromBvidAndPageFromWindow: jest.fn(),
            getPropertyFromWindow: jest.fn(),
            getVideoInfoFromWindowOnplayerManifest: jest.fn(async () => null),
        }));

        const { getVideoIDFromPlayerManifest } = await import("../src/utils/parseVideoID");

        await expect(getVideoIDFromPlayerManifest()).resolves.toBeNull();
    });

    test("getVideoIDFromPlayerManifest derives bvid from aid when manifest has no bvid", async () => {
        jest.doMock("../src/utils/injectedScriptMessageUtils", () => ({
            getBvidFromAidFromWindow: jest.fn(),
            getCidFromBvidAndPageFromWindow: jest.fn(),
            getPropertyFromWindow: jest.fn(),
            getVideoInfoFromWindowOnplayerManifest: jest.fn(async () => ({
                aid: "170001",
                cid: "12345",
                bvid: null,
                p: 1,
            })),
        }));
        jest.doMock("../src/utils/bvidAvidUtils", () => ({
            CalculateAvidToBvid: jest.fn(() => "BV17x411w7KC"),
        }));

        const { getVideoIDFromPlayerManifest } = await import("../src/utils/parseVideoID");

        await expect(getVideoIDFromPlayerManifest()).resolves.toBe("BV17x411w7KC+12345");
    });

    test("getVideoIDFromWindow passes query as payload and timeout as 3rd argument", async () => {
        const getPropertyFromWindow = jest.fn(async () => "BV17x411w7KC+12345");
        jest.doMock("../src/utils/injectedScriptMessageUtils", () => ({
            getBvidFromAidFromWindow: jest.fn(),
            getCidFromBvidAndPageFromWindow: jest.fn(),
            getPropertyFromWindow,
            getVideoInfoFromWindowOnplayerManifest: jest.fn(),
        }));

        const { getVideoIDFromWindow } = await import("../src/utils/parseVideoID");
        const query = { expectedBvid: "BV17x411w7KC" as const, expectedPage: 1, hasExplicitPage: false };
        await expect(getVideoIDFromWindow(query as never, 350)).resolves.toBe("BV17x411w7KC+12345");
        expect(getPropertyFromWindow).toHaveBeenCalledWith(
            { sendType: "getBvID", responseType: "returnBvID" },
            query,
            350,
        );
    });

    test("getBilibiliVideoID ignores stale window ID and falls back to player manifest", async () => {
        const getPropertyFromWindow = jest.fn(async () => "BV1xx411c7mD+11111");
        const getVideoInfoFromWindowOnplayerManifest = jest.fn(async () => ({
            aid: "170001",
            cid: "22222",
            bvid: "BV17x411w7KC",
            p: 1,
        }));
        jest.doMock("../src/utils/injectedScriptMessageUtils", () => ({
            getBvidFromAidFromWindow: jest.fn(),
            getCidFromBvidAndPageFromWindow: jest.fn(),
            getPropertyFromWindow,
            getVideoInfoFromWindowOnplayerManifest,
        }));

        const { getBilibiliVideoID } = await import("../src/utils/parseVideoID");
        await expect(getBilibiliVideoID("https://www.bilibili.com/video/BV17x411w7KC/")).resolves.toBe(
            "BV17x411w7KC+22222",
        );
    });

    test("getBilibiliVideoID rejects stale player manifest matching excludeVideoID", async () => {
        const getPropertyFromWindow = jest.fn(async () => null);
        const getVideoInfoFromWindowOnplayerManifest = jest.fn(async () => ({
            aid: "100",
            cid: "11111",
            bvid: "BV1xx411c7mD",
            p: 1,
        }));
        jest.doMock("../src/utils/injectedScriptMessageUtils", () => ({
            getBvidFromAidFromWindow: jest.fn(),
            getCidFromBvidAndPageFromWindow: jest.fn(),
            getPropertyFromWindow,
            getVideoInfoFromWindowOnplayerManifest,
        }));

        const { getBilibiliVideoID } = await import("../src/utils/parseVideoID");
        await expect(
            getBilibiliVideoID("https://www.bilibili.com/bangumi/play/ep12345", {
                excludeVideoID: "BV1xx411c7mD+11111" as never,
            }),
        ).resolves.toBeNull();
    });

    test("getVideoIDFromURL returns null when cid is unavailable", async () => {
        jest.doMock("../src/utils/injectedScriptMessageUtils", () => ({
            getBvidFromAidFromWindow: jest.fn(),
            getCidFromBvidAndPageFromWindow: jest.fn(async () => null),
            getPropertyFromWindow: jest.fn(),
            getVideoInfoFromWindowOnplayerManifest: jest.fn(),
        }));

        const { getVideoIDFromURL } = await import("../src/utils/parseVideoID");
        await expect(getVideoIDFromURL("https://www.bilibili.com/video/BV17x411w7KC/")).resolves.toBeNull();
    });
});
