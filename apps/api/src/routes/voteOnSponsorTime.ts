import { Request, Response } from "express";
import { voteSegment } from "../service/vote/voteService";
import { Category, SegmentUUID } from "../types/segments.model";
import { UserID } from "../types/user.model";
import { getIP } from "../utils/getIP";
import { hasUnknownFields } from "../utils/validateRequestFields";

export function getUserID(req: Request): UserID {
    return (req.query.userID as UserID) || (req.body?.userID as UserID);
}

export async function voteOnSponsorTime(req: Request, res: Response): Promise<Response> {
    const allowedFields = ["UUID", "userID", "type", "category"] as const;
    if (hasUnknownFields(req.query, allowedFields) || hasUnknownFields(req.body, allowedFields)) {
        return res.sendStatus(400);
    }

    const UUID = (req.query.UUID as SegmentUUID) || (req.body?.UUID as SegmentUUID);
    const userID = res.locals.federationUser || getUserID(req);
    const rawType = req.query.type !== undefined ? req.query.type : req.body?.type;
    const rawCategory = req.query.category !== undefined ? req.query.category : req.body?.category;
    if (rawType !== undefined && rawCategory !== undefined) return res.sendStatus(400);

    let type: number;
    if (rawType !== undefined) {
        const validType = (typeof rawType === "number" && Number.isInteger(rawType))
            || (typeof rawType === "string" && /^-?\d+$/.test(rawType));
        if (!validType) return res.sendStatus(400);
        type = Number(rawType);
    }

    const result = await voteSegment(getIP(req), UUID, userID, type, rawCategory as Category, res.locals.federationUser);
    const response = res.status(result.status);
    if (result.message) return response.send(result.message);
    if (result.json) return response.json(result.json);
    return response.send();
}
