import { CidReplacementEvidence, PreviewFingerprint } from "../../types/cidReplacement.model";
import { evaluateProtectedRegion, mergeRanges, ProtectedSegment } from "./protectedRegion";
import { alignPreviews, frameFeature, pixelDistance, structuralPair } from "./previewFeatures";

export { ProtectedSegment } from "./protectedRegion";
export interface PreviewComparison {
    status: "accepted" | "rejected" | "inconclusive";
    reason: string;
    evidence: CidReplacementEvidence;
}

function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b),
        mid = Math.floor(sorted.length / 2);
    return sorted.length ? (sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2) : 0;
}

export function compareCidPreviews(
    oldPreview: PreviewFingerprint,
    newPreview: PreviewFingerprint,
    protectedSegments: ProtectedSegment[] = [],
): PreviewComparison {
    const oldFrames = oldPreview.frames,
        newFrames = newPreview.frames;
    const evidence: CidReplacementEvidence = {
        oldFrames: oldFrames.length,
        newFrames: newFrames.length,
        matchedFrames: 0,
        matchRatio: 0,
        informativeMatches: 0,
        distinctMatches: 0,
        coverage: 0,
        mismatchTimes: [],
        excludedRanges: [],
        protectedSegments: protectedSegments.length,
        sampleTimes: [],
        strictInformativeTimes: [],
        strictMismatchTimes: [],
        protectedSamples: 0,
        protectedMatchedSamples: 0,
        pairs: [],
        newSampleTimes: [],
        structuralMatchRatio: 0,
        medianOffset: 0,
        regions: [],
    };
    const result = (status: PreviewComparison["status"], reason: string): PreviewComparison => ({ status, reason, evidence });
    const valid = (p: PreviewFingerprint) =>
        Number.isFinite(p.duration) &&
        p.duration >= 60 &&
        p.duration <= 7200 &&
        p.frames.length >= 24 &&
        p.frames.length <= 1200 &&
        p.frames.every(
            (f, i) =>
                Number.isFinite(f.time) &&
                f.time >= 0 &&
                f.time < p.duration &&
                (!i || f.time > p.frames[i - 1].time) &&
                Buffer.from(f.pixels, "base64").length === 432,
        );
    if (!valid(oldPreview) || !valid(newPreview)) return result("inconclusive", "insufficient_previews");
    if (Math.abs(oldPreview.duration - newPreview.duration) >= 1) return result("rejected", "duration_mismatch");
    if (oldPreview.imageUrls.some((url) => newPreview.imageUrls.includes(url))) return result("inconclusive", "shared_preview_source");
    const a = oldFrames.map(frameFeature),
        b = newFrames.map(frameFeature);
    const pairs = (evidence.pairs = alignPreviews(a, b));
    const supported = pairs.filter((p) => p.kind !== "different");
    const structural = pairs.filter(structuralPair);
    const informative = structural.filter((p) => p.informative);
    const matchedOld = new Set(supported.map((p) => p.oldTime)),
        matchedNew = new Set(supported.map((p) => p.newTime));
    const comparedOld = new Set(pairs.map((p) => p.oldTime)),
        comparedNew = new Set(pairs.map((p) => p.newTime));
    const denominator = pairs.length;
    evidence.comparedFrames = denominator;
    evidence.unpairedOldTimes = oldFrames.filter((f) => !comparedOld.has(f.time)).map((f) => f.time);
    evidence.unpairedNewTimes = newFrames.filter((f) => !comparedNew.has(f.time)).map((f) => f.time);
    evidence.matchedFrames = supported.length;
    evidence.matchRatio = denominator ? supported.length / denominator : 0;
    evidence.structuralMatchRatio = denominator ? structural.length / denominator : 0;
    evidence.sampleTimes = oldFrames.map((f) => f.time);
    evidence.newSampleTimes = newFrames.map((f) => f.time);
    evidence.mismatchTimes = [...new Set(pairs.filter((p) => p.kind === "different").flatMap((p) => [p.oldTime, p.newTime]))].sort(
        (x, y) => x - y,
    );
    evidence.strictInformativeTimes = informative.filter((p) => p.correlation >= 0.82).map((p) => p.oldTime);
    evidence.strictMismatchTimes = pairs.filter((p) => !evidence.strictInformativeTimes.includes(p.oldTime)).map((p) => p.oldTime);
    const missingWindows = (frames: typeof oldFrames, matched: Set<number>, compared?: Set<number>): [number, number][] =>
        frames.flatMap((f, i) => {
            if (matched.has(f.time) || (compared && !compared.has(f.time))) return [];
            // Assign half the adjacent sampling gap to each frame. Two isolated misses separated by
            // a matching frame must not merge into a fictitious continuous edit.
            return [
                [
                    i ? (frames[i - 1].time + f.time) / 2 : 0,
                    i + 1 < frames.length ? (f.time + frames[i + 1].time) / 2 : oldPreview.duration,
                ] as [number, number],
            ];
        });
    // Global difference windows do not replace each UUID's coverage and boundary checks.
    evidence.excludedRanges = mergeRanges([
        ...missingWindows(oldFrames, matchedOld, comparedOld),
        ...missingWindows(newFrames, matchedNew, comparedNew),
    ]);
    evidence.uncomparedRanges = mergeRanges([...missingWindows(oldFrames, comparedOld), ...missingWindows(newFrames, comparedNew)]);
    evidence.informativeMatches = informative.length;
    const distinct: number[][] = [];
    for (const p of informative) {
        const pixels = a.find((f) => f.time === p.oldTime).variants[0].pixels;
        if (distinct.length < 12 && distinct.every((d) => pixelDistance(pixels, d) >= 12)) distinct.push(pixels);
    }
    evidence.distinctMatches = distinct.length;
    evidence.coverage =
        informative.length > 1 ? (informative[informative.length - 1].oldTime - informative[0].oldTime) / oldPreview.duration : 0;
    evidence.medianOffset = median(informative.map((p) => p.newTime - p.oldTime));
    // A neighbourhood search must not silently become support for shifted skip timestamps.
    for (let start = 0; start < oldPreview.duration; start += 15) {
        const anchors = informative.filter((p) => p.oldTime >= start && p.oldTime < start + 30);
        if (anchors.length >= 4 && Math.abs(median(anchors.map((p) => p.newTime - p.oldTime))) > 1.5) {
            return result("inconclusive", "timeline_offset");
        }
    }
    if (Math.abs(evidence.medianOffset) > 1.5) return result("inconclusive", "timeline_offset");
    if (!denominator) return result("inconclusive", "insufficient_aligned_evidence");
    const maxChangedRun = Math.min(30, oldPreview.duration * 0.05);
    if (evidence.structuralMatchRatio < 0.6) return result("rejected", "visual_mismatch");
    if (evidence.matchRatio < 0.85) return result("inconclusive", "insufficient_aligned_evidence");
    if (evidence.excludedRanges.some(([start, end]) => end - start > maxChangedRun)) return result("rejected", "visual_mismatch");
    for (let q = 0; q < 4; q++) {
        const inQuarter = (time: number) => Math.min(3, Math.floor((time / oldPreview.duration) * 4)) === q;
        const count = pairs.filter((p) => inQuarter(p.oldTime) && inQuarter(p.newTime)).length;
        if (!count) return result("inconclusive", "insufficient_visual_coverage");
        if (
            count &&
            (supported.filter((p) => inQuarter(p.oldTime) && inQuarter(p.newTime)).length / count < 0.7 ||
                structural.filter((p) => inQuarter(p.oldTime) && inQuarter(p.newTime)).length / count < 0.4)
        ) {
            return result("rejected", "visual_mismatch");
        }
    }
    const maxGap = Math.max(15, oldPreview.duration * 0.025);
    if (
        informative.length < 24 ||
        distinct.length < 8 ||
        evidence.coverage < 0.9 ||
        informative[0].oldTime > oldPreview.duration * 0.05 ||
        informative[informative.length - 1].oldTime < oldPreview.duration * 0.95 ||
        [oldFrames, newFrames].some((frames) => frames.some((f, i) => i > 0 && f.time - frames[i - 1].time > maxGap)) ||
        (["oldTime", "newTime"] as const).some((side) => pairs.some((p, i) => i > 0 && p[side] - pairs[i - 1][side] > maxGap))
    ) {
        return result("inconclusive", "insufficient_visual_coverage");
    }
    const protectedTimes = new Set<number>();
    for (const segment of protectedSegments) {
        for (const t of evidence.sampleTimes.filter((t) => t >= segment.startTime - 10 && t <= segment.endTime + 10)) protectedTimes.add(t);
        evidence.regions.push(evaluateProtectedRegion(segment, oldPreview.duration, evidence));
    }
    evidence.protectedSamples = protectedTimes.size;
    evidence.protectedMatchedSamples = structural.filter((p) => protectedTimes.has(p.oldTime)).length;
    const failure = evidence.regions.find((r) => r.reason);
    if (failure) return result(failure.reason === "segment_region_changed" ? "rejected" : "inconclusive", failure.reason);
    return result("accepted", "matching_content_and_boundaries");
}
