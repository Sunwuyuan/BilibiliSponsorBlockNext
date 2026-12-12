import { db, privateDB } from "../databases/databases";
import { PORT_SEGMENT_USER_ID, portVideoUUID } from "../types/portVideo.model";
import { DBSegment, HashedIP, HiddenType, Segment, SegmentUUID, Service, VideoID, Visibility } from "../types/segments.model";
import { getHash } from "../utils/HashCacheUtil";

import { getPortSegmentUUID } from "../utils/getSubmissionUUID";
import { QueryCacher } from "../utils/queryCacher";
import { cidListKey } from "../service/redis/redisKeys";

/**
 * hide segments by UUID from the same video,
 * provide the video id to clear redis cache
 */
export async function hideSegmentsByUUID(UUIDs: string[], hiddenType = HiddenType.MismatchHidden): Promise<void> {
    if (UUIDs.length === 0) {
        return;
    }
    await db.prepare("run", `UPDATE "sponsorTimes" SET "hidden" = ? WHERE "UUID" IN (${Array(UUIDs.length).fill("?").join(",")})`, [
        hiddenType,
        ...UUIDs,
    ]);
}

export function createSegmentsFromYTB(
    ytbSegments: Segment[],
    bvID: VideoID,
    cid: string,
    ytbID: VideoID,
    timeSubmitted: number,
    reputation: number,
    userAgent: string,
    portRecordUUID: portVideoUUID
): DBSegment[] {
    const hashedBvID = getHash(bvID, 1);
    const newSegments: DBSegment[] = ytbSegments.map((ytbSegment) => {
        return {
            videoID: bvID,
            cid: cid,
            startTime: ytbSegment.segment[0],
            endTime: ytbSegment.segment[1],

            votes: ytbSegment.votes,
            locked: ytbSegment.locked,
            UUID: getPortSegmentUUID(bvID, ytbID, ytbSegment.UUID, timeSubmitted, cid) as SegmentUUID,
            userID: PORT_SEGMENT_USER_ID,
            timeSubmitted: timeSubmitted,
            views: 0,

            category: ytbSegment.category,
            actionType: ytbSegment.actionType,
            service: Service.YouTube,

            videoDuration: ytbSegment.videoDuration,
            hidden: HiddenType.Show,
            reputation: reputation,
            shadowHidden: Visibility.VISIBLE,
            hashedVideoID: hashedBvID,
            userAgent: userAgent,
            description: ytbSegment.description,

            ytbID: ytbID,
            ytbSegmentUUID: ytbSegment.UUID,
            portUUID: portRecordUUID,

        } as DBSegment;
    });
    return newSegments;
}

/**
 * Save segments to the database
 */
export async function saveNewSegments(segments: DBSegment[], hashedIP: HashedIP = "" as HashedIP): Promise<void> {
    if (segments.length === 0) {
        return;
    }
    const sponsorTime = [];
    const privateSponsorTime = [];

    for (const s of segments) {
        sponsorTime.push([
            s.videoID,
            s. cid,
            s.startTime,
            s.endTime,
            s.votes,
            s.locked,
            s.UUID,
            s.userID,
            s.timeSubmitted,
            s.views,
            s.category,
            s.actionType,
            s.service,
            s.videoDuration,
            s.reputation,
            s.shadowHidden,
            s.hashedVideoID,
            s.userAgent,
            s.description,
            s.ytbID,
            s.ytbSegmentUUID,
            s.portUUID,
        ]);

        privateSponsorTime.push([s.videoID, s.cid, hashedIP, s.timeSubmitted, s.service]);
    }
    await db.prepare(
        "run",
        `INSERT INTO "sponsorTimes" ("videoID", "cid", "startTime", "endTime", "votes", "locked", "UUID",
        "userID", "timeSubmitted", "views", "category", "actionType", "service", "videoDuration", "reputation",
        "shadowHidden", "hashedVideoID", "userAgent", "description", "ytbID", "ytbSegmentUUID", "portUUID")
        VALUES ${Array(sponsorTime.length).fill("(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").join(",")}`,
        sponsorTime.flat()
    );
    await privateDB.prepare(
        "run",
        `INSERT INTO "sponsorTimes" ("videoID", "cid", "hashedIP", "timeSubmitted", "service")
        VALUES ${Array(privateSponsorTime.length).fill("(?,?,?,?,?)").join(",")}`,
        privateSponsorTime.flat()
    );

}

export async function updateVotes(segments: DBSegment[]): Promise<void> {
    if (segments.length === 0) {
        return;
    }
    const segmentVotes = [];
    for (const s of segments) {
        segmentVotes.push([s.UUID, s.votes]);
    }
    await db.prepare(
        "run",
        `UPDATE "sponsorTimes" SET "votes" = f."votes"
        FROM (VALUES ${Array(segments.length).fill("(?::TEXT, ?::INT)").join(",")})
        AS f("UUID", "votes") WHERE "sponsorTimes"."UUID" = f."UUID"`,
        segmentVotes.flat()
    );

}

export async function getAllCid(videoID: VideoID): Promise<string[]> {
    const fetchData = async (videoID: VideoID) => {
        return await db.prepare("all", `SELECT DISTINCT cid FROM "sponsorTimes" WHERE "videoID" =?`, [videoID]);
    };
    return await QueryCacher.get(() => fetchData(videoID), cidListKey(videoID));
}
