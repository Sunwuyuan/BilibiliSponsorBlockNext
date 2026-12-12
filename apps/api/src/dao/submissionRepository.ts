import { db, privateDB } from "../databases/databases";
import { QueryExecutor } from "../databases/transaction";
import { ActionType, Category, HashedIP, SegmentUUID, Service, VideoDuration, VideoID, VideoIDHash } from "../types/segments.model";
import { HashedUserID } from "../types/user.model";

export interface SubmittedSegmentRow {
    videoID: VideoID;
    cid: string;
    startTime: number;
    endTime: number;
    UUID: SegmentUUID;
    userID: HashedUserID;
    timeSubmitted: number;
    category: Category;
    actionType: ActionType;
    service: Service;
    videoDuration: VideoDuration;
    reputation: number;
    shadowHidden: number;
    hashedVideoID: VideoIDHash;
    userAgent: string;
    description: string;
}

export function findActiveSubmissionWarnings(userID: HashedUserID, issuedAfter: number): Promise<{ reason: string }[]> {
    return db.prepare(
        "all",
        `SELECT "reason" FROM "warnings"
        WHERE "userID" = ? AND "issueTime" > ? AND enabled = 1 AND type = 0
        ORDER BY "issueTime" DESC`,
        [userID, issuedAfter],
    ) as Promise<{ reason: string }[]>;
}

export function findUserSubmittedTimes(
    userID: HashedUserID,
    videoID: VideoID,
    cid: string,
    service: Service,
): Promise<
    {
        startTime: string;
        endTime: string;
    }[]
> {
    return db.prepare(
        "all",
        `SELECT "startTime", "endTime" FROM "sponsorTimes"
        WHERE "userID" = ? AND "videoID" = ? AND "cid" = ? AND "service" = ? AND "votes" > -1 AND "category" != 'padding' AND "hidden" = 0`,
        [userID, videoID, cid, service],
    ) as Promise<{ startTime: string; endTime: string }[]>;
}

export function findDuplicateSegment(
    videoID: VideoID,
    cid: string,
    service: Service,
    startTime: number,
    endTime: number,
    category: Category,
    actionType: ActionType,
    description: string,
): Promise<{ UUID: SegmentUUID }> {
    return db.prepare(
        "get",
        `SELECT "UUID" FROM "sponsorTimes" WHERE "startTime" = ? AND "endTime" = ?
        AND "category" = ? AND "actionType" = ? AND "description" = ?
        AND "videoID" = ? AND "service" = ? AND "cid" = ?`,
        [startTime, endTime, category, actionType, description, videoID, service, cid],
    ) as Promise<{ UUID: SegmentUUID }>;
}

export function insertSubmittedSegment(segment: SubmittedSegmentRow, connection: QueryExecutor = db): Promise<void> {
    return connection.prepare(
        "run",
        `INSERT INTO public."sponsorTimes"
        ("videoID", "cid", "startTime", "endTime", "votes", "locked", "UUID", "userID", "timeSubmitted", "views",
        "category", "actionType", "service", "videoDuration", "reputation", "shadowHidden", "hashedVideoID", "userAgent", "description")
        VALUES(?, ?, ?, ?, 0, 0, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            segment.videoID,
            segment.cid,
            segment.startTime,
            segment.endTime,
            segment.UUID,
            segment.userID,
            segment.timeSubmitted,
            segment.category,
            segment.actionType,
            segment.service,
            segment.videoDuration,
            segment.reputation,
            segment.shadowHidden,
            segment.hashedVideoID,
            segment.userAgent,
            segment.description,
        ],
    ) as Promise<void>;
}

export function insertPrivateSubmission(
    videoID: VideoID,
    cid: string,
    hashedIP: HashedIP,
    timeSubmitted: number,
    service: Service,
    connection: QueryExecutor = privateDB,
): Promise<void> {
    return connection.prepare(
        "run",
        `INSERT INTO private."sponsorTimes" ("videoID", "cid", "hashedIP", "timeSubmitted", "service") VALUES(?, ?, ?, ?, ?)`,
        [videoID, cid, hashedIP, timeSubmitted, service],
    ) as Promise<void>;
}
