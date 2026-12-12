import { Service, VideoID, VideoIDHash } from "../../types/segments.model";
import { Feature, HashedUserID, UserID } from "../../types/user.model";
import { HashedValue } from "../../types/hash.model";
import { Logger } from "../../utils/logger";
import { RedisCommandArgument } from "@redis/client/dist/lib/commands";
import { getCategoryConfigSignature } from "../../config/categories";

export function skipSegmentsKey(videoID: VideoID, service: Service): string {
    return `segments.v5.${service}.videoID.${videoID}`;
}

export function skipSegmentGroupsKey(videoID: VideoID, cid: string, service: Service): string {
    if (cid === "*") {
        return `segments.groups.v5.${service}.${getCategoryConfigSignature()}.videoID.${videoID}*`;
    }
    return `segments.groups.v5.${service}.${getCategoryConfigSignature()}.videoID.${videoID}.${cid}`;
}

export function skipSegmentsHashKey(hashedVideoIDPrefix: VideoIDHash, service: Service): string {
    hashedVideoIDPrefix = hashedVideoIDPrefix.substring(0, 4) as VideoIDHash;
    if (hashedVideoIDPrefix.length !== 4) Logger.warn(`Redis skip segment hash-prefix key is not length 4! ${hashedVideoIDPrefix}`);

    return `segments.v5.${service}.${hashedVideoIDPrefix}`;
}

export function cidListKey(videoID: VideoID): string {
    return `cid.videoID.${videoID}`;
}

export const shadowHiddenIPKey = (videoID: VideoID, cid: string, timeSubmitted: number, service: Service): string =>
    `segments.v2.${service}.videoID.${videoID}.${cid}.shadow.${timeSubmitted}`;

export const reputationKey = (userID: UserID): string => `reputation.v1.user.${userID}`;

export function ratingHashKey(hashPrefix: VideoIDHash, service: Service): string {
    hashPrefix = hashPrefix.substring(0, 4) as VideoIDHash;
    if (hashPrefix.length !== 4) Logger.warn(`Redis rating hash-prefix key is not length 4! ${hashPrefix}`);

    return `rating.v1.${service}.${hashPrefix}`;
}

export function shaHashKey(singleIter: HashedValue): string {
    if (singleIter.length !== 64) Logger.warn(`Redis sha.hash key is not length 64! ${singleIter}`);

    return `sha.hash.${singleIter}`;
}

export const tempVIPKey = (userID: HashedUserID): string => `vip.temp.${userID}`;

export const videoLabelsKey = (videoID: VideoID, service: Service): string =>
    `labels.v2.${service}.${getCategoryConfigSignature()}.videoID.${videoID}`;

export function videoLabelsHashKey(hashedVideoIDPrefix: VideoIDHash, service: Service): string {
    return `labels.hash.v3.${service}.${getCategoryConfigSignature()}.${hashedVideoIDPrefix.toLowerCase()}`;
}

export function userFeatureKey(userID: HashedUserID, feature: Feature): string {
    return `user.v1.${userID}.feature.${feature}`;
}

export function shouldClientCacheKey(key: RedisCommandArgument): boolean {
    return (key as string).match(/^(?:segments\.|reputation\.|labels\.)/) !== null;
}

export function portVideoCacheKey(videoID: VideoID) {
    return `port.video.v1.videoID.${videoID}`;
}

export function portVideoByHashCacheKey(hashPrefix: string) {
    return `port.video.v1.${hashPrefix.substring(0, 3)}`;
}

export function videoDetailCacheKey(videoID: string) {
    return `video.detail.v2.videoID.${videoID}`;
}

// Legacy Bilibili records use the service value "YouTube".
export function contributionStatsKey(publicUserID: string, year: number, window: number, collectionStartedAt: string): string {
    return `contributions.stats.v7.YouTube.${publicUserID}.${year}.${window}.${Date.parse(collectionStartedAt)}`;
}
