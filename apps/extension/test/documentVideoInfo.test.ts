/**
 * @jest-environment jsdom
 * @jest-environment-options {"url": "https://www.bilibili.com/video/BV1xx411c7mD/"}
 */

import { BVID, CID, NewVideoID } from "../src/types";

describe("document videoInfo helpers", () => {
    beforeEach(() => {
        jest.resetModules();
        window.history.replaceState(null, "", "https://www.bilibili.com/video/BV1xx411c7mD/");
        delete (window as { __INITIAL_STATE__?: unknown }).__INITIAL_STATE__;
        delete (window as { player?: unknown }).player;
    });

    test("readInitialStateVideoID rejects stale __INITIAL_STATE__ when expectedBvid differs", async () => {
        Object.defineProperty(window, "__INITIAL_STATE__", {
            configurable: true,
            value: {
                bvid: "BV1xx411c7mD" as BVID,
                cid: 11111 as unknown as CID,
            },
        });

        const { readInitialStateVideoID } = await import("../src/document/videoInfo");

        expect(
            readInitialStateVideoID({
                expectedBvid: "BV17x411w7KC" as BVID,
                expectedPage: 1,
                hasExplicitPage: false,
            }),
        ).toBeNull();
    });

    test("readInitialStateVideoID resolves part cid from videoData.pages and returns null if missing", async () => {
        Object.defineProperty(window, "__INITIAL_STATE__", {
            configurable: true,
            value: {
                bvid: "BV1xx411c7mD" as BVID,
                cid: 11111 as unknown as CID,
                videoData: {
                    pages: [
                        { page: 1, cid: 11111 as unknown as CID },
                        { page: 2, cid: 22222 as unknown as CID },
                    ],
                },
            },
        });

        const { readInitialStateVideoID } = await import("../src/document/videoInfo");

        expect(
            readInitialStateVideoID({
                expectedBvid: "BV1xx411c7mD" as BVID,
                expectedPage: 2,
                hasExplicitPage: true,
            }),
        ).toBe("BV1xx411c7mD+22222");

        expect(
            readInitialStateVideoID({
                expectedBvid: "BV1xx411c7mD" as BVID,
                expectedPage: 3,
                hasExplicitPage: true,
            }),
        ).toBeNull();
    });

    test("getPlayerManifest waits when player.getManifest still holds the old video", async () => {
        jest.useFakeTimers();
        let manifest = {
            aid: 100 as unknown as number,
            bvid: "BV1xx411c7mD" as BVID,
            cid: 11111 as unknown as CID,
            p: 1,
        };
        Object.defineProperty(window, "player", {
            configurable: true,
            value: {
                getManifest: () => manifest,
            },
        });

        const { getPlayerManifest } = await import("../src/document/videoInfo");

        const promise = getPlayerManifest(
            {
                expectedBvid: "BV17x411w7KC" as BVID,
                expectedPage: 1,
                hasExplicitPage: false,
                excludeVideoID: "BV1xx411c7mD+11111" as NewVideoID,
            },
            500,
        );

        await jest.advanceTimersByTimeAsync(100);
        manifest = {
            aid: 200 as unknown as number,
            bvid: "BV17x411w7KC" as BVID,
            cid: 22222 as unknown as CID,
            p: 1,
        };
        await jest.advanceTimersByTimeAsync(100);

        await expect(promise).resolves.toEqual(manifest);
        jest.useRealTimers();
    });

    test("getPlayerManifest waits when switching parts until manifest.p matches", async () => {
        jest.useFakeTimers();
        let manifest = {
            aid: 100 as unknown as number,
            bvid: "BV1xx411c7mD" as BVID,
            cid: 11111 as unknown as CID,
            p: 1,
        };
        Object.defineProperty(window, "player", {
            configurable: true,
            value: {
                getManifest: () => manifest,
            },
        });

        const { getPlayerManifest } = await import("../src/document/videoInfo");

        const promise = getPlayerManifest(
            {
                expectedBvid: "BV1xx411c7mD" as BVID,
                expectedPage: 2,
                hasExplicitPage: true,
                excludeVideoID: "BV1xx411c7mD+11111" as NewVideoID,
            },
            500,
        );

        await jest.advanceTimersByTimeAsync(100);
        manifest = {
            aid: 100 as unknown as number,
            bvid: "BV1xx411c7mD" as BVID,
            cid: 22222 as unknown as CID,
            p: 2,
        };
        await jest.advanceTimersByTimeAsync(100);

        await expect(promise).resolves.toEqual(manifest);
        jest.useRealTimers();
    });

    test("getPlayerManifest waits on bangumi switch until manifest differs from excludeVideoID", async () => {
        jest.useFakeTimers();
        let manifest = {
            aid: 100 as unknown as number,
            bvid: "BV1xx411c7mD" as BVID,
            cid: 11111 as unknown as CID,
            p: 1,
        };
        Object.defineProperty(window, "player", {
            configurable: true,
            value: {
                getManifest: () => manifest,
            },
        });

        const { getPlayerManifest } = await import("../src/document/videoInfo");

        const promise = getPlayerManifest(
            {
                expectedBvid: null,
                expectedPage: 1,
                hasExplicitPage: false,
                excludeVideoID: "BV1xx411c7mD+11111" as NewVideoID,
            },
            500,
        );

        await jest.advanceTimersByTimeAsync(100);
        manifest = {
            aid: 200 as unknown as number,
            bvid: "BV17x411w7KC" as BVID,
            cid: 33333 as unknown as CID,
            p: 1,
        };
        await jest.advanceTimersByTimeAsync(100);

        await expect(promise).resolves.toEqual(manifest);
        jest.useRealTimers();
    });

    test("getPlayerManifest returns null on timeout when both manifest and __INITIAL_STATE__ remain stale", async () => {
        jest.useFakeTimers();
        Object.defineProperty(window, "__INITIAL_STATE__", {
            configurable: true,
            value: {
                bvid: "BV1xx411c7mD" as BVID,
                cid: 11111 as unknown as CID,
            },
        });
        Object.defineProperty(window, "player", {
            configurable: true,
            value: {
                getManifest: () => ({
                    aid: 100,
                    bvid: "BV1xx411c7mD",
                    cid: 11111,
                    p: 1,
                }),
            },
        });

        const { getPlayerManifest } = await import("../src/document/videoInfo");

        const promise = getPlayerManifest(
            {
                expectedBvid: "BV17x411w7KC" as BVID,
                expectedPage: 1,
                hasExplicitPage: false,
                excludeVideoID: "BV1xx411c7mD+11111" as NewVideoID,
            },
            200,
        );

        await jest.advanceTimersByTimeAsync(300);
        await expect(promise).resolves.toBeNull();
        jest.useRealTimers();
    });
});
