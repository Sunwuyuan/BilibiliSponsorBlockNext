import { Request, Response } from "express";
import { Logger } from "../utils/logger";
import { isUserVIP } from "../service/VIPUserService";
import { getHashCache } from "../utils/HashCacheUtil";
import { db } from "../databases/databases";
import { invalidateSegmentCaches } from "../service/segment/segmentCache";
import { isStrictFiniteNumber } from "../service/segment/submissionValidation";
import { validateCid } from "../service/validate/validator";
import { Service, VideoID } from "../types/segments.model";

const ACTION_NONE = Symbol("none");
const ACTION_UPDATE = Symbol("update");
const ACTION_REMOVE = Symbol("remove");

function shiftSegment(segment: any, shift: { startTime: any; endTime: any }) {
    if (segment.startTime >= segment.endTime) return { action: ACTION_NONE, segment };
    if (shift.startTime >= shift.endTime) return { action: ACTION_NONE, segment };
    const duration = shift.endTime - shift.startTime;
    if (shift.endTime < segment.startTime) {
        // Scenario #1 cut before segment
        segment.startTime -= duration;
        segment.endTime -= duration;
        return { action: ACTION_UPDATE, segment };
    }
    if (shift.startTime > segment.endTime) {
        // Scenario #2 cut after segment
        return { action: ACTION_NONE, segment };
    }
    if (segment.startTime < shift.startTime && segment.endTime > shift.endTime) {
        // Scenario #3 cut inside segment
        segment.endTime -= duration;
        return { action: ACTION_UPDATE, segment };
    }
    if (segment.startTime >= shift.startTime && segment.endTime > shift.endTime) {
        // Scenario #4 cut overlap startTime
        segment.startTime = shift.startTime;
        segment.endTime -= duration;
        return { action: ACTION_UPDATE, segment };
    }
    if (segment.startTime < shift.startTime && segment.endTime <= shift.endTime) {
        // Scenario #5 cut overlap endTime
        segment.endTime = shift.startTime;
        return { action: ACTION_UPDATE, segment };
    }
    if (segment.startTime >= shift.startTime && segment.endTime <= shift.endTime) {
        // Scenario #6 cut overlap startTime and endTime
        return { action: ACTION_REMOVE, segment };
    }
    return { action: ACTION_NONE, segment };
}

export async function postSegmentShift(req: Request, res: Response): Promise<Response> {
    // Collect user input data
    const videoID = req.body.videoID;
    const startTime = Number(req.body.startTime);
    const cid = req.body.cid as string;
    const endTime = Number(req.body.endTime);
    let userID = req.body.userID;

    // Check input data is valid
    if (
        typeof videoID !== "string" ||
        !videoID ||
        typeof userID !== "string" ||
        !userID ||
        !isStrictFiniteNumber(req.body.startTime) ||
        !isStrictFiniteNumber(req.body.endTime) ||
        startTime < 0 ||
        endTime <= startTime ||
        (cid !== undefined && (typeof cid !== "string" || !cid || !validateCid(cid).pass))
    ) {
        return res.status(400).json({
            message: "Bad Format",
        });
    }

    // Check if user is VIP
    userID = await getHashCache(userID);
    const userIsVIP = await isUserVIP(userID);

    if (!userIsVIP) {
        return res.status(403).json({
            message: "Must be a VIP to perform this action.",
        });
    }

    let wroteSegments = false;
    try {
        const segments: { startTime: number; endTime: number; UUID: string; cid: string }[] = await db.prepare(
            "all",
            'SELECT "startTime", "endTime", "UUID", "cid" FROM "sponsorTimes" WHERE "videoID" = ? AND "service" = ?',
            [videoID, Service.YouTube],
        );
        if (cid === undefined && new Set(segments.map((segment) => segment.cid)).size > 1) {
            return res.status(400).json({ message: "cid is required for a multi-part video" });
        }
        const shift = {
            startTime,
            endTime,
        };

        for (const segment of segments) {
            if (cid !== undefined && segment.cid !== cid) continue;
            const result = shiftSegment(segment, shift);
            switch (result.action) {
                case ACTION_UPDATE:
                    wroteSegments = true;
                    await db.prepare("run", 'UPDATE "sponsorTimes" SET "startTime" = ?, "endTime" = ? WHERE "UUID" = ?', [
                        result.segment.startTime,
                        result.segment.endTime,
                        result.segment.UUID,
                    ]);
                    break;
                case ACTION_REMOVE:
                    wroteSegments = true;
                    await db.prepare("run", 'UPDATE "sponsorTimes" SET "startTime" = ?, "endTime" = ?, "votes" = -2 WHERE "UUID" = ?', [
                        result.segment.startTime,
                        result.segment.endTime,
                        result.segment.UUID,
                    ]);
                    break;
            }
        }
    } catch (err) /* istanbul ignore next */ {
        Logger.error(err as string);
        return res.sendStatus(500);
    } finally {
        if (wroteSegments) await invalidateSegmentCaches({ videoID: videoID as VideoID, cid, service: Service.YouTube });
    }

    return res.sendStatus(200);
}
