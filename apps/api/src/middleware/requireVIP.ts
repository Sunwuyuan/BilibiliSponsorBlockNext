import { NextFunction, Request, Response } from "express";
import { isUserVIP } from "../service/VIPUserService";
import { UserID } from "../types/user.model";
import { getHashCache } from "../utils/HashCacheUtil";

/** Accept private IDs only; public user hashes are hashed again, never trusted directly. */
export async function requireVIP(req: Request, res: Response, next: NextFunction): Promise<void> {
    res.set("Cache-Control", "no-store");
    const authorization = req.get("Authorization");
    const bodyID: unknown = req.method === "POST" ? req.body?.userID : undefined;
    const headerID = authorization?.match(/^Bearer ([^\s]+)$/i)?.[1];
    const userID = authorization === undefined ? bodyID : headerID;
    if (
        typeof userID !== "string" ||
        !userID.trim() ||
        userID.length > 256 ||
        (authorization !== undefined && bodyID !== undefined && bodyID !== headerID)
    ) {
        res.status(403).json({ error: "vip_required" });
        return;
    }
    try {
        if (!(await isUserVIP(await getHashCache(userID as UserID)))) {
            res.status(403).json({ error: "vip_required" });
            return;
        }
    } catch {
        res.status(503).json({ error: "authorization_unavailable" });
        return;
    }
    next();
}
