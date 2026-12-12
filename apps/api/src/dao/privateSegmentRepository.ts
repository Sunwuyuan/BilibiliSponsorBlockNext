import { db, privateDB } from "../databases/databases";
import { Postgres } from "../databases/Postgres";
import { shadowHiddenIPKey } from "../service/redis/redisKeys";
import { HashedIP, Service, VideoID } from "../types/segments.model";
import { Logger } from "../utils/logger";
import { promiseOrTimeout } from "../utils/promise";
import { QueryCacher } from "../utils/queryCacher";

export async function findShadowSegmentIPs(
    videoID: VideoID,
    cid: string,
    timeSubmitted: number,
    service: Service,
): Promise<{ hashedIP: HashedIP }[] | null> {
    if (db.highLoad() || privateDB.highLoad()) {
        Logger.error("High load, not handling shadowhide");
        logPostgresStats();
        return null;
    }

    const fetchData = () =>
        privateDB.prepare(
            "all",
            `SELECT "hashedIP" FROM "sponsorTimes" WHERE "videoID" = ? AND ("cid" = ? OR "cid" IS NULL OR "cid" = '') AND "timeSubmitted" = ? AND "service" = ?`,
            [videoID, cid, timeSubmitted, service],
            { useReplica: true },
        ) as Promise<{ hashedIP: HashedIP }[]>;

    try {
        return await promiseOrTimeout(QueryCacher.get(fetchData, shadowHiddenIPKey(videoID, cid, timeSubmitted, service)), 150);
    } catch (error) {
        Logger.error(`skipSegments: Error while trying to find IP: ${error}`);
        logPostgresStats();
        return null;
    }
}

function logPostgresStats(): void {
    if (db instanceof Postgres && privateDB instanceof Postgres) {
        Logger.error(`Postgres stats: ${JSON.stringify(db.getStats())}`);
        Logger.error(`Postgres private stats: ${JSON.stringify(privateDB.getStats())}`);
    }
}
