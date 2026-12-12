import { PreviewPairEvidence, ProtectedRegionEvidence } from "../../types/cidReplacement.model";
import { structuralPair } from "./previewFeatures";

export interface ProtectedSegment {
    startTime: number;
    endTime: number;
}
export interface RegionEvidence {
    sampleTimes: number[];
    newSampleTimes?: number[];
    pairs?: PreviewPairEvidence[];
}

/** Interior edits may be isolated; the nearest samples bracketing each boundary must still agree. */
export function evaluateProtectedRegion(segment: ProtectedSegment, duration: number, evidence: RegionEvidence): ProtectedRegionEvidence {
    const { startTime: start, endTime: end } = segment;
    const result: ProtectedRegionEvidence = {
        startTime: start,
        endTime: end,
        matchRatio: 0,
        structuralMatchRatio: 0,
        boundaryMatched: false,
        reason: null,
    };
    const fail = (reason: string) => ({ ...result, reason });
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || end > duration + 1) {
        return fail("insufficient_segment_coverage");
    }
    const pairs = evidence.pairs ?? [];
    const oldTimes = evidence.sampleTimes,
        newTimes = evidence.newSampleTimes ?? [];
    const oldInside = oldTimes.filter((t) => t >= start && t <= end);
    const newInside = newTimes.filter((t) => t >= start && t <= end);
    const comparedOld = new Set(pairs.map((p) => p.oldTime)),
        comparedNew = new Set(pairs.map((p) => p.newTime));
    const internal = pairs.filter((p) => p.oldTime >= start && p.oldTime <= end && p.newTime >= start - 1 && p.newTime <= end + 1);
    const count = internal.length;
    result.comparedFrames = count;
    result.unpairedOldFrames = oldInside.filter((t) => !comparedOld.has(t)).length;
    result.unpairedNewFrames = newInside.filter((t) => !comparedNew.has(t)).length;
    if (!count || !internal.some((p) => structuralPair(p) && p.informative)) return fail("insufficient_segment_coverage");
    result.matchRatio = internal.filter((p) => p.kind !== "different").length / count;
    result.structuralMatchRatio = internal.filter(structuralPair).length / count;
    // Colour/layout support alone is not enough to migrate a segment.
    if (result.matchRatio < 0.85 || result.structuralMatchRatio < 0.65) return fail("segment_region_changed");
    for (const [times, side] of [
        [oldTimes, "oldTime"],
        [newTimes, "newTime"],
    ] as const) {
        const local = internal.map((p) => p[side]);
        const supported = new Set(internal.filter((p) => p.kind !== "different").map((p) => p[side]));
        let run = 0;
        for (let i = 0; i < local.length; i++) {
            if (supported.has(local[i])) run = 0;
            else {
                run++;
                // Missing samples are not visual differences. Two compared differences
                // in succession still indicate a sustained replacement.
                if (run > 1) return fail("segment_region_changed");
            }
        }
        const first = times.findIndex((t) => t >= start),
            last = times.findIndex((t) => t > end);
        const covered = times.slice(Math.max(0, first - 1), last < 0 ? undefined : last + 1);
        if (covered.some((t, i) => i > 0 && t - covered[i - 1] > 10)) return fail("insufficient_segment_coverage");
        const compared = pairs.map((p) => p[side]);
        const firstPair = compared.findIndex((t) => t >= start),
            lastPair = compared.findIndex((t) => t > end);
        const comparedCoverage = compared.slice(Math.max(0, firstPair - 1), lastPair < 0 ? undefined : lastPair + 1);
        if (comparedCoverage.some((t, i) => i > 0 && t - comparedCoverage[i - 1] > 10)) return fail("insufficient_segment_coverage");
    }
    const boundaryPair = (p: PreviewPairEvidence) => structuralPair(p) && p.informative && p.correlation >= 0.82;
    // A matching blank/flat frame is useful only when the same sequence is anchored
    // on both sides. It never contributes an informative anchor of its own.
    const anchoredBlank = (p: PreviewPairEvidence) =>
        !p.informative &&
        structuralPair(p) &&
        p.difference <= 3 &&
        Math.abs(p.oldTime - p.newTime) <= 1 &&
        [-1, 1].every((direction) =>
            pairs.some(
                (q) =>
                    boundaryPair(q) &&
                    (q.oldTime - p.oldTime) * direction > 0 &&
                    (q.oldTime - p.oldTime) * direction <= 15 &&
                    (q.newTime - p.newTime) * direction > 0 &&
                    (q.newTime - p.newTime) * direction <= 15,
            ),
        );
    for (const boundary of [start, end]) {
        for (const [times, side, other] of [
            [oldTimes, "oldTime", "newTime"],
            [newTimes, "newTime", "oldTime"],
        ] as const) {
            const before = times.filter((t) => t < boundary).slice(-1)[0];
            const after = times.find((t) => t >= boundary);
            const required = [before, after].filter((t) => t !== undefined);
            if (
                !required.length ||
                required.some((t) => Math.abs(t - boundary) > 10) ||
                (before === undefined && boundary > 10) ||
                (after === undefined && duration - boundary > 10)
            ) {
                return fail("insufficient_segment_coverage");
            }
            for (const t of required) {
                const pair = pairs.find((p) => p[side] === t);
                // Permit integer-label rounding, but do not move a scene across a skip boundary.
                const sameSide = pair && (t < boundary ? pair[other] <= boundary + 1 : pair[other] >= boundary - 1);
                const edgeBlank = (t === 0 || duration - t <= 5) && pair && structuralPair(pair) && pair.difference <= 3;
                if (!pair || !sameSide || (!boundaryPair(pair) && !edgeBlank && !anchoredBlank(pair)))
                    return fail("segment_boundary_unverified");
            }
            const anchors = pairs.filter((p) => Math.abs(p[side] - boundary) <= 15 && boundaryPair(p));
            if (anchors.length < 2) return fail("insufficient_segment_coverage");
        }
    }
    result.boundaryMatched = true;
    return result;
}

export function mergeRanges(ranges: [number, number][]): [number, number][] {
    const result: [number, number][] = [];
    for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0])) {
        const last = result[result.length - 1];
        if (last && start <= last[1]) last[1] = Math.max(last[1], end);
        else result.push([start, end]);
    }
    return result;
}
