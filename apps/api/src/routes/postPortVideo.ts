import { validateCid } from "../service/validate/validator";
import { Request, Response } from "express";
import { HiddenType, Service, VideoDuration, VoteType } from "../types/segments.model";
import { db, privateDB } from "../databases/databases";
import { withTransaction } from "../databases/transaction";
import { HashedUserID } from "../types/user.model";
import { getHashCache, getHashedIP } from "../utils/HashCacheUtil";
import { config } from "../config";
import * as youtubeID from "../service/validate/youtubeID";
import * as biliID from "../service/validate/bilibiliID";
import { getVideoDetails } from "../service/api/getVideoDetails";
import { parseUserAgentFromHeaders } from "../utils/userAgent";
import { getMatchVideoUUID, getPortSegmentUUID } from "../utils/getSubmissionUUID";
import { Logger } from "../utils/logger";
import { PORT_SEGMENT_USER_ID, PortVideo, PortVideoInterface } from "../types/portVideo.model";
import { average } from "../utils/array";
import { getYoutubeSegments } from "../service/api/sponsorBlockApi";
import { durationEquals, durationsAllEqual } from "../utils/durationUtil";
import { getHash } from "../utils/HashCacheUtil";

import { getReputation } from "../service/reputationService";
import { getIP } from "../utils/getIP";
import { QueryCacher } from "../utils/queryCacher";
import { invalidateSegmentCaches } from "../service/segment/segmentCache";
import { acquireLock } from "../service/redis/redisLock";
import { vote as votePortVideo } from "./voteOnPortVideo";
import { saveVideoInfo } from "../dao/videoInfo";
import { YouTubeAPI } from "../service/api/youtubeApi";
import { isUserVIP } from "../service/VIPUserService";

type CheckResult = {
    pass: boolean;
    errorMessage: string;
    errorCode: number;
};

const CHECK_PASS: CheckResult = {
    pass: true,
    errorMessage: "",
    errorCode: 0,
};

export async function postPortVideo(req: Request, res: Response): Promise<Response> {
    let bvID = req.query.bvID || req.body.bvID;
    const rawCid = req.query.cid ?? req.body.cid;
    if (rawCid !== undefined && (rawCid === null || rawCid === "" || !validateCid(rawCid).pass)) {
        return res.status(400).send("cid有误");
    }
    let cid = rawCid === undefined ? undefined : String(rawCid);
    let ytbID = req.query.ytbID || req.body.ytbID;
    const verifiedUserID: HashedUserID | undefined = res.locals.federationUser;
    const paramUserID = verifiedUserID || req.query.userID || req.body.userID;
    const paramBiliDuration: VideoDuration = (parseFloat(req.query.biliDuration || req.body.biliDuration) || 0) as VideoDuration;
    const rawIP = getIP(req);

    if (!paramUserID) {
        return res.status(400).send("No userID provided");
    }
    if (config.mode !== "test") {
        try {
            bvID = typeof bvID === "string" && biliID.sanitize(bvID);
            ytbID = typeof ytbID === "string" && youtubeID.sanitize(ytbID);
        } catch {
            return res.status(400).send("视频链接格式有误");
        }
    }
    const invalidCheckResult = checkInvalidFields(bvID, ytbID, paramUserID);
    if (!invalidCheckResult.pass) {
        return res.status(invalidCheckResult.errorCode).send(invalidCheckResult.errorMessage);
    }

    const userID: HashedUserID = verifiedUserID || await getHashCache(paramUserID);
    const hashedBvID = getHash(bvID, 1);
    const lock = await acquireLock(`postPortVideo:${bvID}.${userID}`);
    if (!lock.status) {
        return res.status(429).send("已有正在进行的提交！");
    }

    try {
        const [ytbSegments, biliVideoDetail] = await Promise.all([getYoutubeSegments(ytbID), getVideoDetails(bvID, true)]);
        if (!biliVideoDetail) {
            return res.status(400).send(`无法获取B站视频信息，请重试。
如果始终无法提交，您可以前往项目地址反馈：https://github.com/Sunwuyuan/BilibiliSponsorBlockNext/issues/new`);
        }

        if (!Array.isArray(ytbSegments)) {
            return res.status(502).send("无法获取搬运片段，请稍后重试。");
        }

        // get default cid
        if (!cid) {
            if (biliVideoDetail.page.length != 1) {
                return res.status(400).send("插件暂时不支持绑定分P视频！");
            }
            cid = biliVideoDetail.page[0].cid;
        }

        // get ytb video duration
        let ytbDuration = 0 as VideoDuration;
        if (ytbSegments && ytbSegments.length > 0) {
            ytbDuration = average(ytbSegments.filter((s) => s.videoDuration > 0).map((s) => s.videoDuration)) as VideoDuration;
            Logger.info(`Retrieved ${ytbSegments.length} segments from SB server. Average video duration: ${ytbDuration}s`);
        }
        if (!ytbDuration) {
            ytbDuration = await YouTubeAPI.getYoutubeVideoDuration(ytbID);
        }

        // video duration check
        // we need all three durations to match to proceed
        if (!ytbDuration) {
            return res.status(502).send("无法读取该 YouTube 视频的公开时长。请确认链接指向可公开播放的视频，稍后重试。");
        }
        // check cid
        if (biliVideoDetail?.page.filter((p) => p.cid == cid).length == 0) {
            return res.status(400).send("cid有误！请刷新页面再试");
        }
        // check duration
        const apiBiliDuration = biliVideoDetail?.page.filter((p) => p.cid == cid)[0].duration as VideoDuration;
        if (!paramBiliDuration || !apiBiliDuration) {
            return res.status(400).send(`无法获取B站视频信息，请重试。
如果始终无法提交，您可以前往项目地址反馈：https://github.com/Sunwuyuan/BilibiliSponsorBlockNext/issues/new`);
        }
        if (!durationEquals(paramBiliDuration, apiBiliDuration)) {
            Logger.info(`Submitted bili durations do not match: ${paramBiliDuration}, ${apiBiliDuration}`);
            return res.status(400).send("视频时长异常，请刷新页面重试");
        }
        if (!durationsAllEqual([paramBiliDuration, apiBiliDuration, ytbDuration])) {
            Logger.info(`bili and Ytb durations do not match: ${paramBiliDuration}, ${ytbDuration}`);
            return res.status(400).send("与YouTube视频时长不一致，无法绑定");
        }

        // check existing matches
        const uuidToHide: Set<string> = new Set();
        const existingMatch: PortVideo[] = await db.prepare(
            "all",
            `SELECT "bvID", "cid", "ytbID", "UUID", "votes", "locked", "hidden", "biliDuration", "ytbDuration", "timeSubmitted"
            FROM "portVideo" WHERE "bvID" = ? AND "cid" = ?`,
            [bvID, cid]
        );

        // check if the existing data is exactly the same as the submitted ones
        const exactMatches = existingMatch.filter(
            (port) => port.ytbID == ytbID && durationsAllEqual([port.biliDuration, port.ytbDuration, apiBiliDuration, ytbDuration])
        );
        if (exactMatches.length > 0) {
            if (exactMatches.filter((s) => s.hidden != HiddenType.Show).length > 0) {
                // only check hidden flag, not votes
                // if the record is only hidden due to downvotes, re-show it
                return res.status(409).send("此YouTube视频已被标记为错误的搬运视频！");
            } else {
                // duplicated submission count as upvote
                await votePortVideo(exactMatches[0].UUID, bvID, paramUserID, VoteType.Upvote, rawIP, verifiedUserID);
                return res.json({
                    bvID: exactMatches[0].bvID,
                    cid: exactMatches[0].cid,
                    ytbID: exactMatches[0].ytbID,
                    UUID: exactMatches[0].UUID,
                    votes: exactMatches[0].votes,
                    locked: exactMatches[0].locked,
                } as PortVideoInterface);
            }
        }

        const activeMatches = existingMatch.filter((p) => p.votes > -2 && !p.hidden);
        // one bvid only can have one active match at a time
        // use the highes voted or latest submission as active
        if (activeMatches.length >= 2) {
            activeMatches.sort((a, b) => b.timeSubmitted - a.timeSubmitted);
            activeMatches.slice(1).forEach((p) => uuidToHide.add(p.UUID));
            Logger.error(`Multiple PortVideo match found for bvid: ${bvID}`);
        }

        let hasActive = false;
        if (activeMatches.length > 0) {
            hasActive = true;
            // check video availability, if the existing match video is unavailable, hide them.
            const activeMatch = activeMatches[0];
            if (!durationEquals(activeMatch.biliDuration, apiBiliDuration)) {
                // check bili duration
                uuidToHide.add(activeMatch.UUID);
                hasActive = false;
            } else {
                // check ytb duration
                const activeMatchYtbDuration = await YouTubeAPI.getYoutubeVideoDuration(activeMatch.ytbID);
                if (!activeMatchYtbDuration) return res.status(502).send("暂时无法核对已有绑定的视频时长，请稍后重试。");
                if (!durationsAllEqual([activeMatch.ytbDuration, activeMatch.biliDuration, activeMatchYtbDuration])) {
                    uuidToHide.add(activeMatch.UUID);
                    hasActive = false;
                }
            }
        }

        if (uuidToHide.size > 0) {
            await hideOutdatedMatches(Array.from(uuidToHide));
            await invalidateSegmentCaches({ videoID: bvID, hashedVideoID: hashedBvID, service: Service.YouTube });
        }

        // don't allow multiple active port video matches to be submitted
        if (hasActive) {
            return res.status(409).send("已有搬运视频绑定，请先投票，或在QQ群反馈");
        }

        // prepare to be saved
        const isVIP = await isUserVIP(userID);
        const userAgent = req.query.userAgent ?? req.body.userAgent ?? parseUserAgentFromHeaders(req.headers) ?? "";
        const timeSubmitted = Date.now();
        const matchVideoUUID = getMatchVideoUUID(bvID, ytbID, userID, paramBiliDuration, ytbDuration, timeSubmitted, cid);
        const startingVotes = 0;
        const startingLocked = isVIP ? 1 : 0;
        const reputation = await getReputation(userID);
        const hashedIP = await getHashedIP(rawIP);

        const sponsorTime: unknown[][] = [];
        const privateSponsorTime: unknown[][] = [];

        for (const s of ytbSegments) {
            const newUUID = getPortSegmentUUID(bvID, ytbID, s.UUID, timeSubmitted, cid);

            sponsorTime.push([
                bvID,
                cid,
                s.segment[0],
                s.segment[1],
                startingVotes,
                startingLocked,
                newUUID,
                PORT_SEGMENT_USER_ID,
                timeSubmitted,
                0,
                s.category,
                s.actionType,
                Service.YouTube,
                paramBiliDuration,
                reputation,
                0,
                hashedBvID,
                userAgent,
                s.description,
                ytbID,
                s.UUID,
                matchVideoUUID,
            ]);

            privateSponsorTime.push([bvID, cid, hashedIP, timeSubmitted, Service.YouTube]);
        }
        if (ytbSegments.length > 0) await saveVideoInfo(biliVideoDetail);
        await withTransaction(async (connection) => {
            const publicConnection = connection ?? db;
            const privateConnection = connection ?? privateDB;
            await publicConnection.prepare(
                "run",
                `INSERT INTO public."portVideo" ("bvID", "cid", "ytbID", "UUID", "votes", "locked", "userID", "timeSubmitted",
                 "biliDuration", "ytbDuration", "userAgent", "hidden", "hashedBvID") VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
                [
                    bvID,
                    cid,
                    ytbID,
                    matchVideoUUID,
                    startingVotes,
                    startingLocked,
                    userID,
                    timeSubmitted,
                    paramBiliDuration,
                    ytbDuration,
                    userAgent,
                    0,
                    hashedBvID,
                ]
            );
            await privateConnection.prepare("run", `INSERT INTO private."portVideo" ("bvID", "cid", "UUID", "hashedIP", "timeSubmitted") VALUES (?,?,?,?,?)`, [
                bvID,
                cid,
                matchVideoUUID,
                hashedIP,
                timeSubmitted,
            ]);
            if (sponsorTime.length === 0) return;
            await publicConnection.prepare(
                "run",
                `INSERT INTO public."sponsorTimes" ("videoID", "cid", "startTime", "endTime", "votes", "locked", "UUID",
                "userID", "timeSubmitted", "views", "category", "actionType", "service", "videoDuration", "reputation",
                "shadowHidden", "hashedVideoID", "userAgent", "description", "ytbID", "ytbSegmentUUID", "portUUID")
                VALUES ${Array(sponsorTime.length).fill("(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").join(",")}`,
                sponsorTime.flat()
            );
            await privateConnection.prepare(
                "run",
                `INSERT INTO private."sponsorTimes" ("videoID", "cid", "hashedIP", "timeSubmitted", "service")
                VALUES ${Array(privateSponsorTime.length).fill("(?,?,?,?,?)").join(",")}`,
                privateSponsorTime.flat()
            );
        });

        try {
            QueryCacher.clearPortVideoCache(bvID, hashedBvID);
            if (sponsorTime.length > 0) {
                await invalidateSegmentCaches({ videoID: bvID, hashedVideoID: hashedBvID, service: Service.YouTube });
            }
        } catch (error) {
            Logger.error(`Port submission cache invalidation failed: ${error}`);
        }

        return res.json({
            bvID,
            cid,
            ytbID,
            UUID: matchVideoUUID,
            votes: startingVotes,
            locked: !!startingLocked,
        } as PortVideoInterface);
    } catch (error) {
        Logger.error(error);
        return res.sendStatus(500);
    } finally {
        lock.unlock();
    }
}

function checkInvalidFields(bvID: string, ytbID: string, paramUserID: string): CheckResult {
    const invalidFields = [];
    const errors = [];

    if (typeof ytbID !== "string" || ytbID?.length == 0) {
        invalidFields.push("ytbID");
    }
    if (typeof bvID !== "string" || bvID?.length == 0) {
        invalidFields.push("bvID");
    }

    const minLength = config.minUserIDLength;
    if (typeof paramUserID !== "string" || paramUserID?.length < minLength) {
        invalidFields.push("userID");
        if (paramUserID?.length < minLength) errors.push(`userID must be at least ${minLength} characters long`);
    }

    if (invalidFields.length !== 0) {
        // invalid request
        const formattedFields = invalidFields.join(", ");
        const formattedErrors = errors.join(". ");
        return {
            pass: false,
            errorMessage: `No valid ${formattedFields}. ${formattedErrors}`,
            errorCode: 400,
        };
    }

    return CHECK_PASS;
}

async function hideOutdatedMatches(uuidToHide: string[]) {
    try {
        // delete port video record
        await db.prepare("run", `UPDATE "portVideo" SET hidden = 1 WHERE "UUID" = ANY(?)`, [uuidToHide]);
        // delete all related segments
        await db.prepare("run", `UPDATE "sponsorTimes" SET hidden = 1 WHERE "portUUID" = ANY(?)`, [uuidToHide]);
    } catch (err) {
        Logger.error(err as string);
        throw err;
    }
}
