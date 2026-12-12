import { db } from "../databases/databases";
import { QueryExecutor } from "../databases/transaction";
import { DBSegment, SegmentUUID, Service, VideoDuration, VideoID, VideoIDHash } from "../types/segments.model";

export function findSegmentsByHashPrefix(hashedVideoIDPrefix: VideoIDHash, service: Service): Promise<DBSegment[]> {
    return db.prepare(
        "all",
        `SELECT "videoID", "cid", "startTime", "endTime", "votes", "locked", "UUID", "userID", "category", "actionType",
        "videoDuration", "hidden", "reputation", "shadowHidden", "hashedVideoID", "timeSubmitted", "description",
        "ytbID", "ytbSegmentUUID", "portUUID" FROM "sponsorTimes"
        WHERE "hashedVideoID" LIKE ? AND "service" = ? ORDER BY "startTime"`,
        [`${hashedVideoIDPrefix}%`, service],
        { useReplica: true },
    ) as Promise<DBSegment[]>;
}

export function findSegmentsByVideoID(videoID: VideoID, service: Service): Promise<DBSegment[]> {
    return db.prepare(
        "all",
        `SELECT "cid", "startTime", "endTime", "votes", "locked", "UUID", "userID", "category", "actionType",
        "videoDuration", "hidden", "reputation", "shadowHidden", "timeSubmitted", "description",
        "ytbID", "ytbSegmentUUID", "portUUID" FROM "sponsorTimes"
        WHERE "videoID" = ? AND "service" = ? ORDER BY "startTime"`,
        [videoID, service],
        { useReplica: true },
    ) as Promise<DBSegment[]>;
}

export function findSegmentsForSearch(videoID: VideoID, service: Service): Promise<DBSegment[]> {
    return db.prepare(
        "all",
        `SELECT "cid", "UUID", "timeSubmitted", "startTime", "endTime", "category", "actionType", "votes", "views", "locked", "hidden", "shadowHidden", "userID", "description" FROM "sponsorTimes"
        WHERE "videoID" = ? AND "service" = ? ORDER BY "timeSubmitted"`,
        [videoID, service],
    ) as Promise<DBSegment[]>;
}

export function isSegmentDatabaseUnderHighLoad(): boolean {
    return db.highLoad();
}

export function findSegmentDurationContext(UUID: SegmentUUID): Promise<{
    videoDuration: VideoDuration;
    videoID: VideoID;
    cid: string;
    service: Service;
}> {
    return db.prepare("get", `SELECT "videoDuration", "videoID", "cid", "service" FROM "sponsorTimes" WHERE "UUID" = ?`, [
        UUID,
    ]) as Promise<{ videoDuration: VideoDuration; videoID: VideoID; cid: string; service: Service }>;
}

export function findPreviousVisibleSubmissions(
    videoID: VideoID,
    cid: string,
    service: Service,
): Promise<{ videoDuration: VideoDuration; UUID: SegmentUUID; cid: string }[]> {
    return db.prepare(
        "all",
        `SELECT "videoDuration", "UUID", "cid" FROM "sponsorTimes"
        WHERE "videoID" = ? AND "service" = ? AND "cid" = ? AND
            "hidden" = 0 AND "shadowHidden" = 0 AND
            "actionType" != 'full' AND "votes" > -2 AND "videoDuration" != 0`,
        [videoID, service, cid],
    ) as Promise<{ videoDuration: VideoDuration; UUID: SegmentUUID; cid: string }[]>;
}

export function findLatestVisibleSubmission(
    videoID: VideoID,
    cid: string,
    service: Service,
): Promise<{
    videoDuration: VideoDuration;
    UUID: SegmentUUID;
    timeSubmitted: number;
}> {
    return db.prepare(
        "get",
        `SELECT "videoDuration", "UUID", "timeSubmitted" FROM "sponsorTimes"
        WHERE "videoID" = ? AND "service" = ? AND "cid" = ? AND
            "hidden" = 0 AND "shadowHidden" = 0 AND
            "actionType" != 'full' AND "votes" > -2 AND "videoDuration" != 0
        ORDER BY "timeSubmitted" DESC LIMIT 1`,
        [videoID, service, cid],
    ) as Promise<{ videoDuration: VideoDuration; UUID: SegmentUUID; timeSubmitted: number }>;
}

export function updateSegmentVideoDuration(UUID: SegmentUUID, videoDuration: VideoDuration, connection: QueryExecutor = db): Promise<void> {
    return connection.prepare("run", `UPDATE public."sponsorTimes" SET "videoDuration" = ? WHERE "UUID" = ?`, [
        videoDuration,
        UUID,
    ]) as Promise<void>;
}

export function hideStaleDurationSegments(videoID: VideoID, cid: string, service: Service, videoDuration: VideoDuration): Promise<void> {
    return db.prepare(
        "run",
        `UPDATE "sponsorTimes" SET "hidden" = 1
        WHERE "videoID" = ? AND "cid" = ? AND "service" = ? AND "videoDuration" != ?
        AND "hidden" = 0 AND "shadowHidden" = 0 AND
        "actionType" != 'full' AND "votes" > -2`,
        [videoID, cid, service, videoDuration],
    ) as Promise<void>;
}

export function hideSegmentsSubmittedThrough(videoID: VideoID, cid: string, service: Service, timeSubmitted: number): Promise<void> {
    return db.prepare(
        "run",
        `UPDATE "sponsorTimes" SET "hidden" = 1
        WHERE "videoID" = ? AND "service" = ? AND "cid" = ? AND "timeSubmitted" <= ?
        AND "hidden" = 0 AND "shadowHidden" = 0 AND
        "actionType" != 'full' AND "votes" > -2`,
        [videoID, service, cid, timeSubmitted],
    ) as Promise<void>;
}
