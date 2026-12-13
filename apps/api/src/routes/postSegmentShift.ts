import { Request, Response } from "express";
import { Logger } from "../utils/logger";
import { isUserVIP } from "../service/VIPUserService";
import { getHashCache } from "../utils/HashCacheUtil";
import { db } from "../databases/databases";
import { invalidateSegmentCaches } from "../service/segment/segmentCache";
import { isStrictFiniteNumber } from "../service/segment/submissionValidation";
import { validateCid } from "../service/validate/validator";
import { Service, VideoID } from "../types/segments.model";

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

    try {
        let targetCid = cid;
        if (targetCid === undefined) {
            const parts: { cid: string }[] = await db.prepare(
                "all",
                `SELECT DISTINCT "cid" FROM "sponsorTimes"
                WHERE "videoID" = ? AND "service" = ? LIMIT 2`,
                [videoID, Service.YouTube],
            );
            if (parts.length > 1) return res.status(400).json({ message: "cid is required for a multi-part video" });
            if (!parts.length) return res.sendStatus(200);
            targetCid = parts[0].cid;
        }

        // Keep the original bounds of fully removed segments. For surviving segments,
        // clamp endpoints inside the cut to its start and shift endpoints after it.
        const removed = `"startTime" >= cut.lo AND "endTime" <= cut.hi`;
        await db.prepare(
            "run",
            `WITH cut(lo, hi, duration) AS (
            VALUES (CAST(? AS DOUBLE PRECISION), CAST(? AS DOUBLE PRECISION), CAST(? AS DOUBLE PRECISION))
        ) UPDATE "sponsorTimes" SET
            "votes" = CASE WHEN ${removed} THEN -2 ELSE "votes" END,
            "startTime" = CASE WHEN ${removed} THEN "startTime"
                WHEN "startTime" >= cut.hi THEN "startTime" - cut.duration
                WHEN "startTime" > cut.lo THEN cut.lo ELSE "startTime" END,
            "endTime" = CASE WHEN ${removed} THEN "endTime"
                WHEN "endTime" > cut.hi THEN "endTime" - cut.duration ELSE cut.lo END
            FROM cut WHERE "videoID" = ? AND "service" = ? AND "cid" = ?
                AND "endTime" > cut.lo AND "startTime" < "endTime"`,
            [startTime, endTime, endTime - startTime, videoID, Service.YouTube, targetCid],
        );
        await invalidateSegmentCaches({ videoID: videoID as VideoID, cid: targetCid, service: Service.YouTube });
    } catch (err) /* istanbul ignore next */ {
        Logger.error(err as string);
        return res.sendStatus(500);
    }

    return res.sendStatus(200);
}
