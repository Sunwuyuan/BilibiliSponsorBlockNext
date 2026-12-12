import { db } from "../databases/databases";
import { PortVideo, PortVideoDB, PortVideoInterface, portVideoUUID } from "../types/portVideo.model";
import { HiddenType, VideoID } from "../types/segments.model";
import { getHash } from "../utils/HashCacheUtil";

import { portVideoByHashCacheKey, portVideoCacheKey } from "../service/redis/redisKeys";
import { QueryCacher } from "../utils/queryCacher";

function getPortVideoDBByBvID(bvID: VideoID, downvoteThreshold = -2): Promise<PortVideoDB[]> {
    return db.prepare(
        "all",
        `SELECT "bvID", "cid", "ytbID", "UUID", "votes", "locked", "hidden", "biliDuration", "ytbDuration", "userID", "userAgent" FROM "portVideo"
        WHERE "bvID" = ? AND "hidden" = 0 AND "votes" > ?`,
        [bvID, downvoteThreshold]
    );
}

export function getPortVideoDBByBvIDCached(bvID: VideoID): Promise<PortVideoDB[]> {
    return QueryCacher.get(() => getPortVideoDBByBvID(bvID), portVideoCacheKey(bvID));
}

export async function getPortVideoByBvIDCached(bvID: VideoID): Promise<PortVideo[]> {
    const portVideoDB = await QueryCacher.get(() => getPortVideoDBByBvID(bvID), portVideoCacheKey(bvID));
    portVideoDB.forEach((element) => {
        delete element["userID"];
        delete element["userAgent"];
    });
    return portVideoDB;
}

function getPortVideoDBByHashPrefix(hashPrefix: string): Promise<PortVideoInterface[]> {
    return db.prepare(
        "all",
        `SELECT "bvID", "cid", "ytbID", "UUID", "votes", "locked" FROM "portVideo"
        WHERE "hashedBvID" LIKE ? AND "hidden" = 0 AND "votes" > -2`,
        [`${hashPrefix}%`]
    );
}

export function getPortVideoDBByUUID(uuid: portVideoUUID): Promise<PortVideoDB[]> {
    return db.prepare(
        "all",
        `SELECT "bvID", "cid", "ytbID", "UUID", "votes", "locked", "hidden", "biliDuration", "ytbDuration", "userID", "userAgent", "timeSubmitted", "hashedBvID" FROM "portVideo"
        WHERE "UUID" = ? AND "hidden" = 0 AND "votes" > -2`,
        [uuid]
    );
}

export function getPortVideoByHashPrefixCached(hashPrefix: string): Promise<PortVideoInterface[]> {
    return QueryCacher.get(() => getPortVideoDBByHashPrefix(hashPrefix), portVideoByHashCacheKey(hashPrefix));
}

/**
 * hide port video record by UUID
 * video id is used to clear redis cache
 */
export async function hidePortVideoByUUID(
    UUID: string,
    bvID: VideoID,
    hiddenType = HiddenType.MismatchHidden
): Promise<void> {
    await db.prepare("run", `UPDATE "portVideo" SET "hidden" = ? WHERE "UUID" = ?`, [hiddenType, UUID]);
    QueryCacher.clearPortVideoCache(bvID, getHash(bvID, 1));
}
