import { validateCid } from "../validate/validator";
import { Request } from "express";
import { ActionType, Category, IncomingSegment, Service, VideoDuration, VideoID } from "../../types/segments.model";
import { UserID } from "../../types/user.model";
import { getService } from "../../utils/getService";
import { parseUserAgentFromHeaders } from "../../utils/userAgent";
import { hasUnknownFields } from "../../utils/validateRequestFields";
import { isStrictFiniteNumber } from "./submissionValidation";

export interface SubmissionInput {
    videoID: VideoID;
    cid?: string;
    userID: UserID;
    verifiedUserID?: import("../../types/user.model").HashedUserID;
    service: Service;
    videoDuration: VideoDuration;
    segments: IncomingSegment[];
    userAgent: string;
}

export type SubmissionInputResult =
    { input: SubmissionInput; status?: never; message?: never } | { input?: never; status: number; message: string };

const allowedQueryFields = [
    "videoID",
    "cid",
    "userID",
    "service",
    "videoDuration",
    "userAgent",
    "startTime",
    "endTime",
    "category",
    "actionType",
    "description",
] as const;
const allowedBodyFields = ["videoID", "cid", "userID", "service", "videoDuration", "userAgent", "segments"] as const;
const sharedFields = ["videoID", "cid", "userID", "videoDuration", "userAgent"] as const;

export function parseSubmissionInput(req: Request, verifiedUserID?: import("../../types/user.model").HashedUserID): SubmissionInputResult {
    if (hasUnknownFields(req.query, allowedQueryFields) || hasUnknownFields(req.body, allowedBodyFields)) {
        return { status: 400, message: "Unknown parameter." };
    }

    const conflictingField = sharedFields.find(
        (field) =>
            req.query[field] !== undefined && req.body?.[field] !== undefined && String(req.query[field]) !== String(req.body[field]),
    );
    if (conflictingField) return { status: 400, message: `Conflicting ${conflictingField} values in query and body.` };

    const bodySegments = req.body?.segments;
    if (
        bodySegments !== undefined &&
        (!Array.isArray(bodySegments) ||
            bodySegments.length === 0 ||
            bodySegments.some(
                (segment) =>
                    !segment ||
                    typeof segment !== "object" ||
                    !Array.isArray(segment.segment) ||
                    segment.segment.length !== 2 ||
                    typeof segment.category !== "string" ||
                    !segment.segment.every(isStrictFiniteNumber),
            ))
    ) {
        return { status: 400, message: "No valid segments." };
    }

    const rawVideoDuration = req.query.videoDuration ?? req.body?.videoDuration;
    if (rawVideoDuration !== undefined && (!isStrictFiniteNumber(rawVideoDuration) || Number(rawVideoDuration) < 0)) {
        return { status: 400, message: "No valid videoDuration." };
    }

    const rawCid = req.query.cid ?? req.body?.cid;
    if (rawCid !== undefined && (rawCid === null || rawCid === "" || !validateCid(rawCid).pass)) {
        return { status: 400, message: "No valid cid. cid有误" };
    }

    const userID = (verifiedUserID || req.query.userID || req.body?.userID) as UserID;
    if (!userID) return { status: 400, message: "No userID provided" };

    const rawSegments = bodySegments ?? [
        {
            segment: [req.query.startTime as string, req.query.endTime as string],
            category: req.query.category as Category,
            actionType: (req.query.actionType as ActionType) ?? ActionType.Skip,
            description: (req.query.description as string) || "",
        },
    ];
    const segments = (rawSegments as IncomingSegment[]).map((segment) => ({
        ...segment,
        actionType: segment.actionType ?? ActionType.Skip,
        description: segment.description ?? "",
        segment: [...segment.segment],
    }));

    return {
        input: {
            videoID: (req.query.videoID || req.body?.videoID) as VideoID,
            cid: rawCid === undefined ? undefined : String(rawCid),
            userID,
            verifiedUserID,
            service: getService(req.query.service, req.body?.service),
            videoDuration: (parseFloat(rawVideoDuration as string) || 0) as VideoDuration,
            segments,
            userAgent: (req.query.userAgent ?? req.body?.userAgent ?? parseUserAgentFromHeaders(req.headers) ?? "") as string,
        },
    };
}
