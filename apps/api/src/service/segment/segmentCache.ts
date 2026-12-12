import { config } from "../../config";
import { findSegmentsByHashPrefix, findSegmentsByVideoID } from "../../dao/segmentRepository";
import { DBSegment, Service, VideoID, VideoIDHash } from "../../types/segments.model";
import { UserID } from "../../types/user.model";
import { getHash } from "../../utils/HashCacheUtil";
import { Logger } from "../../utils/logger";
import { QueryCacher } from "../../utils/queryCacher";
import { cloudflareCachePurger } from "../cloudflareCache";
import redis from "../redis/redis";
import {
    reputationKey,
    skipSegmentGroupsKey,
    skipSegmentsHashKey,
    skipSegmentsKey,
    videoLabelsHashKey,
    videoLabelsKey,
} from "../redis/redisKeys";
import { SegmentGroup } from "./segmentSelection";

const segmentCacheTTL = 300;

export async function getSegmentsByHash(hashedVideoIDPrefix: VideoIDHash, service: Service): Promise<DBSegment[]> {
    const cachePrefix = hashedVideoIDPrefix.substring(0, 4) as VideoIDHash;
    const fetchFromDB = () => findSegmentsByHashPrefix(cachePrefix, service);
    const candidates = await QueryCacher.get(fetchFromDB, skipSegmentsHashKey(cachePrefix, service), segmentCacheTTL);

    return hashedVideoIDPrefix.length > cachePrefix.length
        ? candidates.filter((segment) => segment.hashedVideoID?.startsWith(hashedVideoIDPrefix))
        : candidates;
}

export function getSegmentsByVideoID(videoID: VideoID, service: Service): Promise<DBSegment[]> {
    return QueryCacher.get(() => findSegmentsByVideoID(videoID, service), skipSegmentsKey(videoID, service), segmentCacheTTL);
}

export function getSegmentGroups(
    videoID: VideoID,
    cid: string,
    service: Service,
    fetchGroups: () => Promise<SegmentGroup[]>,
    useCache: boolean
): Promise<SegmentGroup[]> {
    return useCache && config.useCacheForSegmentGroups
        ? QueryCacher.get(fetchGroups, skipSegmentGroupsKey(videoID, cid, service), segmentCacheTTL)
        : fetchGroups();
}

export function getVideoLabelsByHash<T>(
    hashPrefix: VideoIDHash,
    service: Service,
    fetchLabels: () => Promise<T>
): Promise<T> {
    return hashPrefix.length === 4
        ? QueryCacher.get(fetchLabels, videoLabelsHashKey(hashPrefix, service), segmentCacheTTL)
        : fetchLabels();
}

export interface SegmentCacheTarget {
    videoID: VideoID;
    cid?: string;
    hashedVideoID?: VideoIDHash;
    service?: Service;
    reputationUserID?: UserID;
}

export async function invalidateSegmentCaches(target: SegmentCacheTarget): Promise<void> {
    const service = target.service ?? Service.YouTube;
    const hashedVideoID = target.hashedVideoID ?? getHash(target.videoID, 1);
    const fourCharacterPrefix = hashedVideoID.substring(0, 4) as VideoIDHash;
    const operations: Promise<unknown>[] = [
        redis.del(skipSegmentsKey(target.videoID, service)),
        redis.del(skipSegmentsHashKey(hashedVideoID, service)),
        redis.del(videoLabelsKey(target.videoID, service)),
        redis.del(videoLabelsHashKey(fourCharacterPrefix, service)),
    ];

    operations.push(
        !target.cid || target.cid === "*"
            ? redis.delPattern(skipSegmentGroupsKey(target.videoID, "*", service))
            : redis.del(skipSegmentGroupsKey(target.videoID, target.cid, service))
    );
    if (target.reputationUserID) operations.push(redis.del(reputationKey(target.reputationUserID)));

    cloudflareCachePurger.enqueue(hashedVideoID);
    const results = await Promise.allSettled(operations);
    results.forEach((result) => {
        if (result.status === "rejected") Logger.error(`Failed to invalidate segment cache: ${result.reason}`);
    });
}

export function invalidateSegmentCachesByVideoID(videoID: VideoID, cid?: string): Promise<void> {
    return invalidateSegmentCaches({ videoID, cid });
}
