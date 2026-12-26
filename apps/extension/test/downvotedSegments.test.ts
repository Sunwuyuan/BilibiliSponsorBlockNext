/** @jest-environment jsdom */
import type { BVID } from "../src/types";
import { SponsorHideType } from "../src/types";

describe("Utils.addHiddenSegment", () => {
    let mockConfig: {
        config: { trackDownvotes: boolean; trackDownvotesInPrivate: boolean };
        local: {
            downvotedSegments: Record<
                string,
                { segments: Array<{ uuid: string; hidden: SponsorHideType }>; lastAccess: number }
            >;
        };
        forceLocalUpdate: jest.Mock;
    };
    let utils: { addHiddenSegment: (videoID: BVID, segmentUUID: string, hidden: SponsorHideType) => Promise<void> };

    beforeEach(async () => {
        jest.resetModules();

        (global as unknown as { chrome: unknown }).chrome = {
            extension: { inIncognitoContext: false },
        };

        mockConfig = {
            config: {
                trackDownvotes: true,
                trackDownvotesInPrivate: false,
            },
            local: {
                downvotedSegments: {},
            },
            forceLocalUpdate: jest.fn(),
        };

        jest.doMock("../src/config", () => ({
            __esModule: true,
            default: mockConfig,
        }));
        jest.doMock("../src/utils/hash", () => ({
            getVideoIDHash: jest.fn(async (id: string) => `abcd_${id}`),
            getHash: jest.fn(async (val: string) => `hash_${val}`),
        }));
        jest.doMock("../src/utils/dom", () => ({
            findValidElementFromSelector: jest.fn(),
        }));
        jest.doMock("../src/utils/pageUtils", () => ({
            getActivePlayerVideo: jest.fn(),
        }));
        jest.doMock("../src/player/PlayerSurface", () => ({
            getPlayerSurface: jest.fn(),
        }));

        const { default: Utils } = await import("../src/utils");
        utils = new Utils();
    });

    test("clearing a non-downvoted segment does not delete another downvoted segment on the same video", async () => {
        const videoID = "BV1test123456" as BVID;

        await utils.addHiddenSegment(videoID, "seg-downvoted", SponsorHideType.Downvoted);
        expect(mockConfig.local.downvotedSegments.abcd.segments).toEqual([
            { uuid: "hash_seg-downvoted", hidden: SponsorHideType.Downvoted },
        ]);

        mockConfig.forceLocalUpdate.mockClear();
        await utils.addHiddenSegment(videoID, "seg-never-downvoted", SponsorHideType.Visible);

        expect(mockConfig.local.downvotedSegments.abcd.segments).toEqual([
            { uuid: "hash_seg-downvoted", hidden: SponsorHideType.Downvoted },
        ]);
        expect(mockConfig.forceLocalUpdate).not.toHaveBeenCalled();
    });

    test("clearing an actually downvoted segment removes only that entry and cleans up empty videos", async () => {
        const videoID = "BV1test123456" as BVID;

        await utils.addHiddenSegment(videoID, "seg-1", SponsorHideType.Downvoted);
        await utils.addHiddenSegment(videoID, "seg-2", SponsorHideType.Hidden);

        await utils.addHiddenSegment(videoID, "seg-1", SponsorHideType.Visible);
        expect(mockConfig.local.downvotedSegments.abcd.segments).toEqual([
            { uuid: "hash_seg-2", hidden: SponsorHideType.Hidden },
        ]);

        await utils.addHiddenSegment(videoID, "seg-2", SponsorHideType.Visible);
        expect(mockConfig.local.downvotedSegments.abcd).toBeUndefined();
        expect(mockConfig.forceLocalUpdate).toHaveBeenCalledWith("downvotedSegments");
    });
});
