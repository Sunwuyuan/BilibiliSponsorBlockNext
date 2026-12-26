/** @jest-environment node */
import { ActionType, CID, Category, SegmentUUID, SponsorHideType, SponsorSourceType, SponsorTime } from "../src/types";
import { findNextSegmentJumpTime, getSegmentJumpTarget } from "../src/utils/segmentJump";

function makeSegment(UUID: string, segment: [number, number], options: Partial<SponsorTime> = {}): SponsorTime {
    return {
        UUID: UUID as SegmentUUID,
        cid: "cid-1" as CID,
        segment,
        category: "sponsor" as Category,
        actionType: ActionType.Skip,
        hidden: SponsorHideType.Visible,
        source: SponsorSourceType.Server,
        ...options,
    };
}

describe("getSegmentJumpTarget", () => {
    test("returns clamped end time for range segments and start time for POI segments", () => {
        expect(getSegmentJumpTarget({ segment: [15, 45], actionType: ActionType.Skip }, 120)).toBe(45);
        expect(getSegmentJumpTarget({ segment: [15, 150], actionType: ActionType.Skip }, 120)).toBe(120);
        expect(getSegmentJumpTarget({ segment: [35, 35], actionType: ActionType.Poi }, 120)).toBe(35);
        expect(getSegmentJumpTarget({ segment: [35, 45], actionType: ActionType.Poi }, 120)).toBe(35);
        expect(getSegmentJumpTarget({ segment: [-5, -1], actionType: ActionType.Skip }, 120)).toBe(0);
    });
});

describe("findNextSegmentJumpTime", () => {
    const segments: SponsorTime[] = [
        makeSegment("seg-hidden", [5, 10], { hidden: SponsorHideType.Downvoted }),
        makeSegment("seg-full", [0, 200], { actionType: ActionType.Full }),
        makeSegment("seg-late", [120, 140]),
        makeSegment("seg-early", [20, 30]),
        makeSegment("seg-poi", [75, 75], { actionType: ActionType.Poi }),
    ];

    test("jumps to next visible non-Full segment with +0.5s tolerance", () => {
        expect(findNextSegmentJumpTime(segments, 10, "next")?.segment.UUID).toBe("seg-early");
        expect(findNextSegmentJumpTime(segments, 19.7, "next")?.segment.UUID).toBe("seg-poi");
        expect(findNextSegmentJumpTime(segments, 75, "next")?.segment.UUID).toBe("seg-late");
        expect(findNextSegmentJumpTime(segments, 125, "next")).toBeNull();
    });

    test("jumps to previous visible non-Full segment with -1.5s tolerance", () => {
        expect(findNextSegmentJumpTime(segments, 125, "prev")?.segment.UUID).toBe("seg-late");
        expect(findNextSegmentJumpTime(segments, 121, "prev")?.segment.UUID).toBe("seg-poi");
        expect(findNextSegmentJumpTime(segments, 75.5, "prev")?.segment.UUID).toBe("seg-early");
        expect(findNextSegmentJumpTime(segments, 20.5, "prev")).toBeNull();
    });

    test("handles empty or non-finite inputs", () => {
        expect(findNextSegmentJumpTime([], 10, "next")).toBeNull();
        expect(findNextSegmentJumpTime(segments, NaN, "next")).toBeNull();
    });
});
