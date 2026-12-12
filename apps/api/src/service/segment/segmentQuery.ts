import { config } from "../../config";
import { supportsCategoryAction } from "../../config/categories";
import { findShadowSegmentIPs } from "../../dao/privateSegmentRepository";
import { isSegmentDatabaseUnderHighLoad } from "../../dao/segmentRepository";
import {
    ActionType,
    Category,
    DBSegment,
    HashedIP,
    IPAddress,
    Segment,
    Service,
    VideoID,
    VideoIDHash,
    Visibility,
} from "../../types/segments.model";
import { getHashCache } from "../../utils/HashCacheUtil";
import { Logger } from "../../utils/logger";
import { getSegmentGroups, getSegmentsByHash } from "./segmentCache";
import { buildSegmentGroups, chooseSegmentsFromGroups } from "./segmentSelection";
import { belongsToRequester, passesPublicSegmentState } from "./segmentVisibility";
import { getReputation } from "../reputationService";

export interface SegmentQuerySpec {
    categories: Category[];
    actionTypes: ActionType[];
    service: Service;
    cid?: string;
}

export interface SegmentQueryResult {
    videos: Record<string, { segments: Segment[] }>;
    containsShadowHiddenSegments: boolean;
}

interface RequestVisibilityCache {
    segmentIPs: Map<string, Promise<{ hashedIP: HashedIP }[] | null>>;
    requesterHashedIP?: Promise<HashedIP>;
}

async function filterVisibleSegments(
    segments: DBSegment[],
    requesterIP: IPAddress,
    service: Service,
    cache: RequestVisibilityCache,
): Promise<{ segments: DBSegment[]; includesRequesterOnlySegment: boolean }> {
    const visibility = await Promise.all(
        segments.map(async (segment) => {
            if (!passesPublicSegmentState(segment)) return null;
            if (segment.shadowHidden === Visibility.VISIBLE) return { segment, requesterOnly: false };

            const key = `${segment.videoID}:${segment.cid}:${segment.timeSubmitted}:${service}`;
            if (!cache.segmentIPs.has(key)) {
                cache.segmentIPs.set(key, findShadowSegmentIPs(segment.videoID, segment.cid, segment.timeSubmitted, service));
            }
            const segmentIPs = await cache.segmentIPs.get(key);
            if (!segmentIPs?.length) return null;

            cache.requesterHashedIP ??= getHashCache((requesterIP + config.globalSalt) as IPAddress);
            const requesterHashedIP = await cache.requesterHashedIP;
            return belongsToRequester(segmentIPs, requesterHashedIP) ? { segment, requesterOnly: true } : null;
        }),
    );

    return {
        segments: visibility.filter((entry) => entry !== null).map((entry) => entry.segment),
        includesRequesterOnlySegment: visibility.some((entry) => entry?.requesterOnly),
    };
}

async function loadCurrentReputations(segments: DBSegment[]): Promise<DBSegment[]> {
    const highLoad = isSegmentDatabaseUnderHighLoad();
    const reputations = await Promise.all(
        segments.map((segment) =>
            segment.userID && !highLoad ? getReputation(segment.userID).catch((error) => Logger.error(error)) : null,
        ),
    );

    return segments.map((segment, index) => ({
        ...segment,
        reputation: segment.userID ? Math.min(segment.reputation, reputations[index] || Infinity) : segment.reputation,
    }));
}

async function chooseSegments(
    videoID: VideoID,
    cid: string,
    service: Service,
    segments: DBSegment[],
    useCache: boolean,
): Promise<DBSegment[]> {
    const buildGroups = async () => buildSegmentGroups(await loadCurrentReputations(segments));
    return chooseSegmentsFromGroups(await getSegmentGroups(videoID, cid, service, buildGroups, useCache));
}

function mapSegment(segment: DBSegment): Segment {
    return {
        cid: segment.cid,
        category: segment.category,
        actionType: segment.actionType,
        segment: [segment.startTime, segment.endTime],
        UUID: segment.UUID,
        videoDuration: segment.videoDuration,
        locked: segment.locked,
        votes: segment.votes,
        description: segment.description,
    };
}

export async function querySegmentsByHash(
    hashedVideoIDPrefix: VideoIDHash,
    spec: SegmentQuerySpec,
    requesterIP: IPAddress,
): Promise<SegmentQueryResult> {
    const candidates = (await getSegmentsByHash(hashedVideoIDPrefix, spec.service)).filter((segment) =>
        supportsCategoryAction(segment.category, segment.actionType),
    );
    const containsShadowHiddenSegments = candidates.some((segment) => segment.shadowHidden !== Visibility.VISIBLE);
    const segmentsByVideo = new Map<VideoID, Map<string, DBSegment[]>>();

    for (const segment of candidates) {
        if (spec.cid && segment.cid != spec.cid) continue;
        const cidMap = segmentsByVideo.get(segment.videoID) ?? new Map<string, DBSegment[]>();
        const cidSegments = cidMap.get(segment.cid) ?? [];
        cidSegments.push(segment);
        cidMap.set(segment.cid, cidSegments);
        segmentsByVideo.set(segment.videoID, cidMap);
    }

    const visibilityCache: RequestVisibilityCache = { segmentIPs: new Map() };
    const groups = [...segmentsByVideo.entries()].flatMap(([videoID, cidMap]) =>
        [...cidMap.entries()].map(([cid, segments]) => ({ videoID, cid, segments })),
    );
    const preparedGroups = await Promise.all(
        groups.map(async ({ videoID, cid, segments }) => {
            const visible = await filterVisibleSegments(segments, requesterIP, spec.service, visibilityCache);
            const chosen = await chooseSegments(videoID, cid, spec.service, visible.segments, !visible.includesRequesterOnlySegment);
            return {
                videoID,
                responseSegments: chosen
                    .filter((segment) => spec.categories.includes(segment.category) && spec.actionTypes.includes(segment.actionType))
                    .map(mapSegment),
            };
        }),
    );

    const videos: Record<string, { segments: Segment[] }> = {};
    for (const { videoID, responseSegments } of preparedGroups) {
        if (responseSegments.length === 0) continue;
        videos[videoID] ??= { segments: [] };
        videos[videoID].segments.push(...responseSegments);
    }
    return { videos, containsShadowHiddenSegments };
}
