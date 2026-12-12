import {
    CidReplacementEvidence,
    LocalSegmentEvidence,
    LocalWindowStats,
    PreviewFingerprint,
    PreviewPairEvidence,
    SegmentVerification,
    SemanticSkipEvidence,
} from "../../types/cidReplacement.model";
import { compareCidPreviews, PreviewComparison } from "./previewComparison";
import { alignPreviews, frameFeature, FrameFeature, pixelDistance, structuralPair } from "./previewFeatures";
import { evaluateProtectedRegion, ProtectedSegment } from "./protectedRegion";
import { eligibleSemanticSkip, evaluateSemanticSkip } from "./semanticSkip";

interface Segment extends ProtectedSegment {
    UUID: string;
    actionType: string;
    category?: string;
}
const LOCAL_REASONS = new Set(["visual_mismatch", "timeline_offset", "insufficient_aligned_evidence", "insufficient_visual_coverage"]);
const rejectedReason = (reason: string) =>
    ["segment_region_changed", "local_context_mismatch", "one_side_context_mismatch", "duration_mismatch"].includes(reason);

function median(values: number[]): number {
    const v = [...values].sort((a, b) => a - b),
        m = Math.floor(v.length / 2);
    return v.length ? (v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2) : 0;
}

function windowStats(a: FrameFeature[], b: FrameFeature[], pairs: PreviewPairEvidence[], start: number, end: number): LocalWindowStats {
    const old = a.filter((f) => f.time >= start && f.time <= end),
        next = b.filter((f) => f.time >= start && f.time <= end);
    const local = pairs.filter((p) => p.oldTime >= start && p.oldTime <= end && p.newTime >= start && p.newTime <= end);
    const comparedOld = new Set(pairs.map((p) => p.oldTime)),
        comparedNew = new Set(pairs.map((p) => p.newTime));
    const supported = local.filter((p) => p.kind !== "different"),
        structured = local.filter(structuralPair);
    const informative = structured.filter((p) => p.informative),
        count = local.length,
        distinct: number[][] = [];
    for (const p of informative) {
        const pixels = old.find((f) => f.time === p.oldTime).variants[0].pixels;
        if (distinct.length < 12 && distinct.every((v) => pixelDistance(v, pixels) >= 12)) distinct.push(pixels);
    }
    let longestMissing = 0;
    for (const side of ["oldTime", "newTime"] as const) {
        const frames = local.map((p) => ({ time: p[side] }));
        const matched = new Set(supported.map((p) => p[side]));
        let beginning: number = null;
        for (let i = 0; i < frames.length; i++) {
            if (matched.has(frames[i].time)) {
                beginning = null;
                continue;
            }
            const left = i ? (frames[i - 1].time + frames[i].time) / 2 : start;
            const right = i + 1 < frames.length ? (frames[i].time + frames[i + 1].time) / 2 : end;
            if (beginning === null) beginning = left;
            longestMissing = Math.max(longestMissing, right - beginning);
        }
    }
    let longestUncompared = 0;
    for (const side of ["oldTime", "newTime"] as const) {
        const times = [start, ...local.map((p) => p[side]), end];
        for (let i = 1; i < times.length; i++) longestUncompared = Math.max(longestUncompared, times[i] - times[i - 1]);
    }
    return {
        start,
        end,
        oldFrames: old.length,
        newFrames: next.length,
        supported: supported.length,
        structural: structured.length,
        comparedFrames: count,
        unpairedOldFrames: old.filter((f) => !comparedOld.has(f.time)).length,
        unpairedNewFrames: next.filter((f) => !comparedNew.has(f.time)).length,
        longestUncompared,
        matchRatio: count ? supported.length / count : 0,
        structuralMatchRatio: count ? structured.length / count : 0,
        informative: informative.length,
        distinct: distinct.length,
        coverage:
            informative.length > 1 && end > start
                ? (informative[informative.length - 1].oldTime - informative[0].oldTime) / (end - start)
                : 0,
        medianOffset: median(informative.map((p) => p.newTime - p.oldTime)),
        longestMissing,
    };
}

function localCheck(a: FrameFeature[], b: FrameFeature[], duration: number, segment: Segment, padding: 30 | 60): LocalSegmentEvidence {
    const start = Math.max(0, segment.startTime - padding),
        end = Math.min(duration, segment.endTime + padding);
    // The halo is only for pairing and bracketing samples. Ratios use the requested window.
    const old = a.filter((p) => p.time >= Math.max(0, start - 10) && p.time <= end + 10);
    const next = b.filter((p) => p.time >= Math.max(0, start - 10) && p.time <= end + 10);
    const pairs = alignPreviews(old, next);
    const core = evaluateProtectedRegion(segment, duration, {
        sampleTimes: old.map((p) => p.time),
        newSampleTimes: next.map((p) => p.time),
        pairs,
    });
    const window = windowStats(old, next, pairs, start, end);
    const before = windowStats(old, next, pairs, start, segment.startTime),
        after = windowStats(old, next, pairs, segment.endTime, end);
    const anchors = pairs.filter((p) => p.oldTime >= start && p.oldTime <= end && p.informative && structuralPair(p));
    let offsetProblem = Math.abs(window.medianOffset) > 1.5;
    for (let t = start; t < end; t += 15) {
        const chunk = anchors.filter((p) => p.oldTime >= t && p.oldTime < t + 30);
        if (chunk.length >= 4 && Math.abs(median(chunk.map((p) => p.newTime - p.oldTime))) > 1.5) offsetProblem = true;
    }
    let reason: string = null;
    // Negative observations take precedence over insufficient coverage: an expansion cannot
    // dilute a known mismatch in the near context or at the skip boundary.
    if (core.reason) reason = core.reason;
    else if (offsetProblem) reason = "local_timeline_offset";
    else if (!window.comparedFrames) reason = "insufficient_local_evidence";
    else if (window.matchRatio < 0.85 || window.structuralMatchRatio < 0.6 || window.longestMissing > 15) reason = "local_context_mismatch";
    else if ([before, after].some((s) => s.end - s.start >= 20 && s.comparedFrames && (s.matchRatio < 0.7 || s.structuralMatchRatio < 0.5)))
        reason = "one_side_context_mismatch";
    else if (
        window.informative < 6 ||
        window.distinct < 3 ||
        window.coverage < 0.8 ||
        window.longestUncompared > 15 ||
        [before, after].some((s) => s.end - s.start >= 20 && s.informative < 2)
    )
        reason = "insufficient_local_evidence";
    return {
        padding,
        reason,
        window,
        before,
        after,
        core,
        boundaryPairs: pairs.filter((p) => Math.abs(p.oldTime - segment.startTime) <= 15 || Math.abs(p.oldTime - segment.endTime) <= 15),
    };
}

/** Global success is reusable only after checking this UUID's boundaries. A local proof is never a CID alias. */
export function verifyCidSegments(oldPreview: PreviewFingerprint, newPreview: PreviewFingerprint, segments: Segment[]): PreviewComparison {
    const global = compareCidPreviews(oldPreview, newPreview);
    const evidence: CidReplacementEvidence = global.evidence;
    evidence.globalStatus = global.status;
    evidence.globalReason = global.reason;
    evidence.protectedSegments = segments.filter((s) => s.actionType !== "full").length;
    const checks: SegmentVerification[] = (evidence.segmentChecks = []);
    let a: FrameFeature[], b: FrameFeature[];
    const localMemo = new Map<string, LocalSegmentEvidence>();
    const semanticMemo = new Map<string, SemanticSkipEvidence>();
    const checkLocal = (segment: Segment, padding: 30 | 60) => {
        const key = `${segment.startTime}:${segment.endTime}:${padding}`;
        if (localMemo.has(key)) return localMemo.get(key);
        if (localMemo.size >= 100) return null;
        a ??= oldPreview.frames.map(frameFeature);
        b ??= newPreview.frames.map(frameFeature);
        const result = localCheck(a, b, oldPreview.duration, segment, padding);
        localMemo.set(key, result);
        return result;
    };
    for (const segment of segments) {
        const check: SegmentVerification = {
            UUID: segment.UUID,
            startTime: segment.startTime,
            endTime: segment.endTime,
            actionType: segment.actionType,
            status: "inconclusive",
            scope: "none",
            reason: global.reason,
        };
        checks.push(check);
        if (global.status === "accepted") {
            const region = segment.actionType === "full" ? null : evaluateProtectedRegion(segment, oldPreview.duration, evidence);
            if (region) evidence.regions.push(region);
            check.reason = region?.reason ?? "matching_content_and_boundaries";
            check.status = region?.reason ? (rejectedReason(region.reason) ? "rejected" : "inconclusive") : "accepted";
            check.scope = "global";
        } else if (segment.actionType === "full" || !LOCAL_REASONS.has(global.reason)) {
            check.status = global.status;
            if (segment.actionType === "full") check.reason = "full_requires_global_check";
        } else {
            const near = checkLocal(segment, 30);
            if (!near) {
                check.reason = "too_many_local_regions";
                continue;
            }
            check.localAttempts = [near];
            check.scope = "local30";
            let result = near;
            if (near.reason === "insufficient_local_evidence") {
                const expanded = checkLocal(segment, 60);
                if (!expanded) {
                    check.reason = "too_many_local_regions";
                    continue;
                }
                check.localAttempts.push(expanded);
                check.scope = "local60";
                result = expanded;
            }
            check.reason = result.reason ?? "matching_local_content_and_boundaries";
            check.status = result.reason ? (rejectedReason(result.reason) ? "rejected" : "inconclusive") : "accepted";
        }
        if (
            check.status !== "accepted" &&
            eligibleSemanticSkip(segment) &&
            (global.status === "accepted" || LOCAL_REASONS.has(global.reason))
        ) {
            const key = `${segment.category}:${segment.startTime}:${segment.endTime}`;
            if (!semanticMemo.has(key) && semanticMemo.size < 100) {
                a ??= oldPreview.frames.map(frameFeature);
                b ??= newPreview.frames.map(frameFeature);
                semanticMemo.set(key, evaluateSemanticSkip(a, b, evidence.pairs, oldPreview.duration, segment));
            }
            check.semantic = semanticMemo.get(key);
            if (check.semantic && !check.semantic.reasons.length) {
                check.status = "accepted";
                check.scope = "semantic";
                check.reason = "matching_semantic_skip_context";
            }
        }
    }
    const accepted = checks.filter((c) => c.status === "accepted");
    const protectedTimes = new Set(
        evidence.sampleTimes.filter((t) => segments.some((s) => s.actionType !== "full" && t >= s.startTime - 10 && t <= s.endTime + 10)),
    );
    evidence.protectedSamples = protectedTimes.size;
    evidence.protectedMatchedSamples = (evidence.pairs ?? []).filter((p) => structuralPair(p) && protectedTimes.has(p.oldTime)).length;
    return {
        evidence,
        status: accepted.length ? "accepted" : checks.some((c) => c.status === "inconclusive") ? "inconclusive" : "rejected",
        reason: accepted.length
            ? accepted.length === checks.length
                ? "verified_segments"
                : "some_segments_unverified"
            : (checks.find((c) => c.status === "inconclusive")?.reason ?? checks[0]?.reason ?? "no_source_segments"),
    };
}
