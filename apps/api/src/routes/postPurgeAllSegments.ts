import { Logger } from "../utils/logger";
import { getHashCache } from "../utils/HashCacheUtil";
import { isUserVIP } from "../service/VIPUserService";
import { Request, Response } from "express";
import { HashedUserID, UserID } from "../types/user.model";
import { Service, VideoID, VideoIDHash } from "../types/segments.model";
import { db } from "../databases/databases";
import { invalidateSegmentCaches } from "../service/segment/segmentCache";

export async function postPurgeAllSegments(req: Request, res: Response): Promise<Response> {
    const userID = req.body.userID as UserID;
    const service = (req.body.service as Service) ?? Service.YouTube;
    const videoID = req.body.videoID as VideoID;

    if (typeof userID !== "string" || !userID || typeof videoID !== "string" || !videoID || service !== Service.YouTube) {
        //invalid request
        return res.sendStatus(400);
    }

    //hash the userID
    const hashedUserID: HashedUserID = await getHashCache(userID);

    try {
        const vipState = await isUserVIP(hashedUserID);
        if (!vipState) {
            return res.status(403).json({
                message: "Must be a VIP to perform this action.",
            });
        }

        await db.prepare("run", `UPDATE "sponsorTimes" SET "hidden" = 1 WHERE "videoID" = ? AND "service" = ?`, [videoID, service]);

        const hashedVideoID: VideoIDHash = await getHashCache(videoID, 1);
        await invalidateSegmentCaches({
            videoID,
            hashedVideoID,
            service,
        });
    } catch (err) /* istanbul ignore next */ {
        Logger.error(err as string);
        return res.sendStatus(500);
    }
    return res.sendStatus(200);
}
