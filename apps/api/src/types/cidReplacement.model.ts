import { VideoID } from "./segments.model";

export const CID_ALGORITHM = "bili-cid-migration-v5-semantic-skip";
// Policy changes do not require downloading unchanged visual features again.
export const CID_FINGERPRINT_VERSION = "bili-preview-v2-lanczos";

export interface PreviewFrame {
    time: number;
    /** 16 x 9 RGB thumbnail, base64 encoded; never a video or audio download. */
    pixels: string;
}

export interface PreviewFingerprint {
    duration: number;
    frames: PreviewFrame[];
    imageUrls: string[];
}

export interface CidReplacementEvidence {
    oldFrames: number;
    newFrames: number;
    matchedFrames: number;
    matchRatio: number;
    informativeMatches: number;
    distinctMatches: number;
    coverage: number;
    mismatchTimes: number[];
    excludedRanges: [number, number][];
    protectedSegments: number;
    sampleTimes: number[];
    strictInformativeTimes: number[];
    strictMismatchTimes: number[];
    protectedSamples: number;
    protectedMatchedSamples: number;
    originChecks?: { cid: string; evidence: CidReplacementEvidence }[];
    downloadedBytes?: number;
    /** Ordered, one-to-one preview pairs; these times never replace segment timestamps. */
    pairs?: PreviewPairEvidence[];
    newSampleTimes?: number[];
    structuralMatchRatio?: number;
    medianOffset?: number;
    regions?: ProtectedRegionEvidence[];
    segmentChecks?: SegmentVerification[];
    globalStatus?: "accepted" | "rejected" | "inconclusive";
    globalReason?: string;
    /** Similarity ratios use compared pairs, not the larger raw sample count. */
    comparedFrames?: number;
    unpairedOldTimes?: number[];
    unpairedNewTimes?: number[];
    uncomparedRanges?: [number, number][];
}

export interface PreviewPairEvidence {
    oldTime: number;
    newTime: number;
    kind: "strong" | "similar" | "appearance" | "different";
    informative: boolean;
    correlation: number;
    difference: number;
    colorSimilarity: number;
}

export interface ProtectedRegionEvidence {
    startTime: number;
    endTime: number;
    matchRatio: number;
    structuralMatchRatio: number;
    boundaryMatched: boolean;
    reason: string | null;
    comparedFrames?: number;
    unpairedOldFrames?: number;
    unpairedNewFrames?: number;
}

export interface LocalWindowStats {
    start: number;
    end: number;
    oldFrames: number;
    newFrames: number;
    supported: number;
    structural: number;
    matchRatio: number;
    structuralMatchRatio: number;
    informative: number;
    distinct: number;
    coverage: number;
    medianOffset: number;
    longestMissing: number;
    comparedFrames?: number;
    unpairedOldFrames?: number;
    unpairedNewFrames?: number;
    longestUncompared?: number;
}

export interface LocalSegmentEvidence {
    padding: 30 | 60;
    reason: string | null;
    window: LocalWindowStats;
    before: LocalWindowStats;
    after: LocalWindowStats;
    core: ProtectedRegionEvidence;
    boundaryPairs: PreviewPairEvidence[];
}

export interface SegmentVerification {
    UUID: string;
    startTime: number;
    endTime: number;
    actionType: string;
    status: "accepted" | "rejected" | "inconclusive";
    scope: "global" | "local30" | "local60" | "semantic" | "none";
    reason: string;
    localAttempts?: LocalSegmentEvidence[];
    semantic?: SemanticSkipEvidence;
}

export interface SemanticTimelineEvidence {
    comparedFrames: number;
    support: number;
    structural: number;
    informative: number;
    distinct: number;
    longestDifference: number;
    longestUncompared: number;
}

export interface SemanticSkipEvidence {
    category: string;
    reasons: string[];
    core: SemanticTimelineEvidence;
    window: SemanticTimelineEvidence;
    thirds: number[];
    strictAnchors: number;
    maximumOffset: number;
    boundaries: {
        time: number;
        bracketed: boolean;
        gap: number;
        exteriorAnchors: number;
        before: { oldTime: number; newTime: number } | null;
        after: { oldTime: number; newTime: number } | null;
        crossings: { oldTime: number; newTime: number }[];
    }[];
}

export interface CidReplacement {
    videoID: VideoID;
    oldCid: string;
    newCid: string;
    status: "migrated" | "rejected" | "inconclusive";
    reason: string;
    duration: number;
    algorithm: string;
    evidence: CidReplacementEvidence | null;
    checkedAt: number;
    retryAfter: number;
    migrationId?: string;
    migratedSegments?: MigratedSegment[];
    /** Negative disk-cache results apply only to this exact candidate snapshot. */
    candidateSnapshotHash?: string;
}

export interface MigratedSegment {
    UUID: string;
    originCid: string;
    startTime: number;
    endTime: number;
    category: string;
    actionType: string;
    videoDuration: number;
    timeSubmitted: number;
}

export interface MigrationCandidate extends Omit<MigratedSegment, "originCid"> {
    cid: string;
    ported: number;
}
