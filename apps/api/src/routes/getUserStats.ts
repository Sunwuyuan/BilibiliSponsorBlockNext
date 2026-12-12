import { db } from "../databases/databases";
import { getHashCache } from "../utils/HashCacheUtil";
import { Request, Response } from "express";
import { HashedUserID, UserID } from "../types/user.model";
import { config } from "../config";
import { Logger } from "../utils/logger";
import { isUserBanned } from "../service/checkBan";
import { getCategoryNames } from "../config/categories";
import { ActionType } from "../types/segments.model";
type nestedObj = Record<string, Record<string, number>>;
const maxRewardTimePerSegmentInSeconds = config.maxRewardTimePerSegmentInSeconds ?? 86400;

async function dbGetUserSummary(userID: HashedUserID, fetchCategoryStats: boolean, fetchActionTypeStats: boolean) {
    // Disabled categories still contribute to historical user statistics.
    const categories = getCategoryNames(true);
    const actionTypes = Object.values(ActionType);
    const aggregateParams: string[] = [];
    let additionalQuery = "";
    if (fetchCategoryStats) {
        additionalQuery += categories
            .map((name, index) => `SUM(CASE WHEN "category" = ? THEN 1 ELSE 0 END) as "category${index}",`)
            .join("\n");
        aggregateParams.push(...categories);
    }
    if (fetchActionTypeStats) {
        additionalQuery += actionTypes
            .map((type, index) => `SUM(CASE WHEN "actionType" = ? THEN 1 ELSE 0 END) as "action${index}",`)
            .join("\n");
        aggregateParams.push(...actionTypes);
    }
    try {
        const countShadowHidden = (await isUserBanned(userID)) ? 2 : 1; // if shadowbanned, count shadowhidden as well
        const row = await db.prepare(
            "get",
            `
            SELECT SUM(CASE WHEN "shadowHidden"=1 THEN 0 ELSE ((CASE WHEN "endTime" - "startTime" > ? THEN ? ELSE "endTime" - "startTime" END) / 60) * "views" END) as "minutesSaved",
            ${additionalQuery}
            count(*) as "segmentCount"
            FROM "sponsorTimes"
            WHERE "userID" = ? AND "votes" > -2 AND "shadowHidden" != ?`,
            [maxRewardTimePerSegmentInSeconds, maxRewardTimePerSegmentInSeconds, ...aggregateParams, userID, countShadowHidden],
        );
        const source = row.minutesSaved != null ? row : {};
        const handler = { get: (target: Record<string, any>, name: string) => target?.[name] || 0 };
        const proxy = new Proxy(source, handler);
        const result = {} as nestedObj;

        result.overallStats = {
            minutesSaved: proxy.minutesSaved,
            segmentCount: proxy.segmentCount,
        };
        if (fetchCategoryStats) {
            result.categoryCount = Object.fromEntries(categories.map((name, index) => [name, proxy[`category${index}`]]));
        }
        if (fetchActionTypeStats) {
            result.actionTypeCount = Object.fromEntries(actionTypes.map((type, index) => [type, proxy[`action${index}`]]));
        }
        return result;
    } catch (err) /* istanbul ignore next */ {
        Logger.error(err as string);
        return null;
    }
}

async function dbGetUsername(userID: HashedUserID) {
    try {
        const row = await db.prepare("get", `SELECT "userName" FROM "userNames" WHERE "userID" = ?`, [userID]);
        return row?.userName ?? userID;
    } catch (err) /* istanbul ignore next */ {
        return false;
    }
}

export async function getUserStats(req: Request, res: Response): Promise<Response> {
    const userID = req.query.userID as UserID;
    const hashedUserID: HashedUserID = userID ? await getHashCache(userID) : (req.query.publicUserID as HashedUserID);
    const fetchCategoryStats = req.query.fetchCategoryStats == "true";
    const fetchActionTypeStats = req.query.fetchActionTypeStats == "true";

    if (hashedUserID == undefined) {
        //invalid request
        return res.status(400).send("Invalid userID or publicUserID parameter");
    }
    const segmentSummary = await dbGetUserSummary(hashedUserID, fetchCategoryStats, fetchActionTypeStats);
    const responseObj = {
        userID: hashedUserID,
        userName: await dbGetUsername(hashedUserID),
        ...segmentSummary,
    } as Record<string, nestedObj | string>;
    return res.send(responseObj);
}
