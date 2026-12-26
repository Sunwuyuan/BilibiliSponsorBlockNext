import { ActionType, SponsorHideType, SponsorTime } from "../types";

export interface SegmentJumpResult {
    segment: SponsorTime;
    targetTime: number;
}

export function getSegmentJumpTarget(
    segment: { segment: [number, number]; actionType?: ActionType },
    duration?: number,
): number {
    const [start, end] = segment.segment;
    const rawTarget = segment.actionType === ActionType.Poi || end === undefined || end <= start ? start : end;
    if (!Number.isFinite(rawTarget)) return 0;
    const clampedMin = Math.max(0, rawTarget);
    return Number.isFinite(duration) && duration > 0 ? Math.min(duration, clampedMin) : clampedMin;
}

export function findNextSegmentJumpTime(
    segments: SponsorTime[] | null | undefined,
    currentTime: number,
    direction: "next" | "prev",
): SegmentJumpResult | null {
    if (!Array.isArray(segments) || segments.length === 0 || !Number.isFinite(currentTime)) {
        return null;
    }

    const candidates = segments
        .filter(
            (item) =>
                item &&
                item.hidden === SponsorHideType.Visible &&
                item.actionType !== ActionType.Full &&
                Array.isArray(item.segment) &&
                Number.isFinite(item.segment[0]),
        )
        .slice()
        .sort((a, b) => a.segment[0] - b.segment[0]);

    if (candidates.length === 0) return null;

    if (direction === "next") {
        const next = candidates.find((item) => item.segment[0] > currentTime + 0.5);
        return next ? { segment: next, targetTime: Math.max(0, next.segment[0]) } : null;
    }

    for (let i = candidates.length - 1; i >= 0; i--) {
        if (candidates[i].segment[0] < currentTime - 1.5) {
            return { segment: candidates[i], targetTime: Math.max(0, candidates[i].segment[0]) };
        }
    }
    return null;
}
