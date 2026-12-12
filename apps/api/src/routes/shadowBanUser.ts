import { Request, Response } from "express";
import { getCategoryNames } from "../config/categories";
import { setUserShadowBan } from "../service/segment/shadowBan";
import { isUserVIP } from "../service/VIPUserService";
import { HashedUserID, UserID } from "../types/user.model";
import { getHashCache } from "../utils/HashCacheUtil";
import { Logger } from "../utils/logger";
import { parseCategories } from "../utils/parseParams";

export async function shadowBanUser(req: Request, res: Response): Promise<Response> {
    const userID = req.query.userID as UserID;
    const adminUserIDInput = req.query.adminUserID as UserID;
    const type = Number.parseInt((req.query.type as string) ?? "1");
    if (Number.isNaN(type)) return res.sendStatus(400);

    const enabled = req.query.enabled === undefined || req.query.enabled === "true";
    const updateOldSubmissions = req.query.unHideOldSubmissions !== "false";
    const categories = parseCategories(req, getCategoryNames());
    if (!adminUserIDInput || !userID || type <= 0) return res.sendStatus(400);

    try {
        const adminUserID = (await getHashCache(adminUserIDInput)) as HashedUserID;
        if (!(await isUserVIP(adminUserID))) return res.sendStatus(403);
        return res.sendStatus(await setUserShadowBan(userID, enabled, updateOldSubmissions, type, categories));
    } catch (error) {
        Logger.error(error as string);
        return res.sendStatus(500);
    }
}
