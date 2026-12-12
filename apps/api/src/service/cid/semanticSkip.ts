import { PreviewPairEvidence, SemanticSkipEvidence, SemanticTimelineEvidence } from "../../types/cidReplacement.model";
import { compareFrames, FrameFeature, pixelDistance, structuralPair } from "./previewFeatures";

export interface SemanticSegment {
    startTime: number;
    endTime: number;
    actionType: string;
    category?: string;
}
export const eligibleSemanticSkip = (s: SemanticSegment): boolean =>
    s.actionType === "skip" && ["sponsor", "selfpromo", "intro", "outro"].includes(s.category);
const informative = (p: PreviewPairEvidence) => p.informative && structuralPair(p);
const anchor = (p: PreviewPairEvidence) => informative(p) && p.correlation >= 0.82;
const median = (values: number[]) => {
    const v = [...values].sort((a, b) => a - b),
        m = Math.floor(v.length / 2);
    return v.length ? (v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2) : 0;
};
const within = (pairs: PreviewPairEvidence[], start: number, end: number) =>
    pairs.filter((p) => p.oldTime >= start && p.oldTime <= end && p.newTime >= start - 1 && p.newTime <= end + 1);

/** Time weighting prevents dense sampling in one matching shot from hiding a long edit.
 * Missing samples are coverage gaps, never fabricated mismatches. */
function timeline(pairs: PreviewPairEvidence[], frames: FrameFeature[], start: number, end: number): SemanticTimelineEvidence {
    const distinct: number[][] = [];
    for (const p of pairs.filter(informative)) {
        const pixels = frames.find((f) => f.time === p.oldTime).variants[0].pixels;
        if (distinct.length < 3 && distinct.every((d) => pixelDistance(d, pixels) >= 12)) distinct.push(pixels);
    }
    let support = 1,
        structural = 1,
        longestDifference = 0,
        longestUncompared = 0;
    for (const side of ["oldTime", "newTime"] as const) {
        let total = 0,
            supported = 0,
            structured = 0,
            run = 0;
        for (let i = 0; i < pairs.length; i++) {
            const p = pairs[i],
                time = Math.max(start, Math.min(end, p[side]));
            const left = i ? Math.max(start, (pairs[i - 1][side] + time) / 2) : start;
            const right = i + 1 < pairs.length ? Math.min(end, (time + pairs[i + 1][side]) / 2) : end;
            // Unobserved time is assessed separately by longestUncompared.
            const weight = Math.max(0, Math.min(10, right - left));
            total += weight;
            if (p.kind !== "different") {
                supported += weight;
                run = 0;
            } else {
                run += weight;
                longestDifference = Math.max(longestDifference, run);
            }
            if (informative(p)) structured += weight;
        }
        support = Math.min(support, total ? supported / total : 0);
        structural = Math.min(structural, total ? structured / total : 0);
        const times = [start, ...pairs.map((p) => Math.max(start, Math.min(end, p[side]))), end];
        longestUncompared = Math.max(longestUncompared, ...times.slice(1).map((t, i) => t - times[i]));
    }
    return {
        comparedFrames: pairs.length,
        support,
        structural,
        informative: pairs.filter(informative).length,
        distinct: distinct.length,
        longestDifference,
        longestUncompared,
    };
}

/** Additive evidence for an existing skip label, not an ad classifier or a whole-CID alias.
 * Keep the original timestamps. Partial content changes inside the skip may be harmless,
 * but matching content must span the skip and reconnect to the surrounding video. */
export function evaluateSemanticSkip(
    a: FrameFeature[],
    b: FrameFeature[],
    pairs: PreviewPairEvidence[],
    duration: number,
    segment: SemanticSegment,
): SemanticSkipEvidence {
    const { startTime: start, endTime: end } = segment;
    const from = Math.max(0, start - 30),
        to = Math.min(duration, end + 30);
    const corePairs = within(pairs, start, end),
        windowPairs = within(pairs, from, to);
    const core = timeline(corePairs, a, start, end),
        window = timeline(windowPairs, a, from, to);
    const thirds = [0, 1, 2].map(
        (i) =>
            corePairs.filter(
                (p) => informative(p) && p.oldTime >= start + ((end - start) * i) / 3 && p.oldTime <= start + ((end - start) * (i + 1)) / 3,
            ).length,
    );
    const anchors = windowPairs.filter(anchor);
    let maximumOffset = Math.abs(median(anchors.map((p) => p.newTime - p.oldTime)));
    for (let t = from; t < to; t += 15) {
        const chunk = anchors.filter((p) => p.oldTime >= t && p.oldTime < t + 30);
        if (chunk.length >= 3) maximumOffset = Math.max(maximumOffset, Math.abs(median(chunk.map((p) => p.newTime - p.oldTime))));
    }
    const boundaries: SemanticSkipEvidence["boundaries"] = [];
    for (const [time, isStart] of [
        [start, true],
        [end, false],
    ] as const) {
        const before = anchors
            .filter((p) => p.oldTime <= time && p.newTime <= time + 1 && time - p.oldTime <= 15 && time - p.newTime <= 16)
            .pop();
        const after = anchors.find((p) => p.oldTime >= time && p.newTime >= time - 1 && p.oldTime - time <= 15 && p.newTime - time <= 16);
        const edge = isStart ? start === 0 : end === duration;
        const exterior = anchors.filter((p) =>
            isStart ? p.oldTime <= start && p.newTime <= start + 1 : p.oldTime >= end && p.newTime >= end - 1,
        );
        if (exterior.length >= 2) maximumOffset = Math.max(maximumOffset, Math.abs(median(exterior.map((p) => p.newTime - p.oldTime))));
        const bracketed = !!(before || time === 0) && !!(after || time === duration);
        const gap = before && after ? Math.max(after.oldTime - before.oldTime, after.newTime - before.newTime) : 0;
        const crossings: { oldTime: number; newTime: number }[] = [];
        // An alternate match across the boundary signals possible movement of the skip.
        // It is a veto only: never select it to improve the original timestamp pairing.
        for (const p of windowPairs.filter((p) => !anchor(p) && Math.abs(p.oldTime - time) <= 8 && Math.abs(p.newTime - time) <= 8)) {
            for (const [source, target, oldSide] of [
                [a, b, true],
                [b, a, false],
            ] as const) {
                const targetTime = oldSide ? p.newTime : p.oldTime;
                const targetFrame = target.find((f) => f.time === targetTime);
                for (const f of source.filter(
                    (f) =>
                        Math.abs(f.time - targetTime) <= 10 &&
                        ((f.time < time - 1 && targetTime >= time) || (f.time > time + 1 && targetTime < time)),
                )) {
                    const q = oldSide ? compareFrames(f, targetFrame) : compareFrames(targetFrame, f);
                    if (q.kind === "strong") crossings.push({ oldTime: q.oldTime, newTime: q.newTime });
                }
            }
        }
        boundaries.push({
            time,
            bracketed: bracketed && (edge || exterior.length >= 2),
            gap,
            before: before ? { oldTime: before.oldTime, newTime: before.newTime } : null,
            after: after ? { oldTime: after.oldTime, newTime: after.newTime } : null,
            exteriorAnchors: exterior.length,
            crossings,
        });
    }
    const reasons: string[] = [];
    if (
        !eligibleSemanticSkip(segment) ||
        !Number.isFinite(start) ||
        !Number.isFinite(end) ||
        start < 0 ||
        end > duration ||
        end - start < 20 ||
        end - start > 300
    )
        reasons.push("semantic_ineligible_interval");
    if (core.comparedFrames < 6 || core.informative < 4 || core.distinct < 3 || thirds.some((n) => !n))
        reasons.push("semantic_insufficient_distributed_anchors");
    if (core.support < 0.7 || core.structural < 0.5) reasons.push("semantic_core_mismatch");
    if (core.longestDifference > 12) reasons.push("semantic_sustained_difference");
    if (core.longestUncompared > 12 || window.longestUncompared > 15) reasons.push("semantic_insufficient_coverage");
    if (window.support < 0.7 || window.structural < 0.6 || anchors.length < 6) reasons.push("semantic_context_mismatch");
    if (maximumOffset > 1.5) reasons.push("semantic_timeline_offset");
    if (boundaries.some((boundary) => !boundary.bracketed || boundary.gap > 20 || boundary.crossings.length))
        reasons.push("semantic_boundary_unverified");
    return { category: segment.category, reasons, core, window, thirds, strictAnchors: anchors.length, maximumOffset, boundaries };
}
