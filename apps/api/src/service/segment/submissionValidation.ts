import { config } from "../../config";
import { getCategoryDefinition, isCategoryEnabled, supportsCategoryAction } from "../../config/categories";
import * as biliID from "../validate/bilibiliID";
import { validateCid, validatePrivateUserID } from "../validate/validator";
import { ActionType, IncomingSegment, Service, VideoID } from "../../types/segments.model";
import { UserID } from "../../types/user.model";

export interface CheckResult {
    pass: boolean;
    errorMessage: string;
    errorCode: number;
}

export const CHECK_PASS: CheckResult = { pass: true, errorMessage: "", errorCode: 0 };

export function isStrictFiniteNumber(value: unknown): boolean {
    if (typeof value === "number") return Number.isFinite(value);
    if (typeof value !== "string" || !/^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(value)) return false;
    return Number.isFinite(Number(value));
}

export function validateSubmissionIdentity(videoID: VideoID, cid: string, userID: UserID, service: Service): CheckResult {
    const invalidFields: string[] = [];
    const errors: string[] = [];
    if (typeof videoID !== "string" || videoID.length === 0) invalidFields.push("videoID");
    if (service === Service.YouTube && config.mode !== "test") {
        const sanitizedVideoID = biliID.validate(videoID) ? videoID : biliID.sanitize(videoID);
        if (!biliID.validate(sanitizedVideoID)) {
            invalidFields.push("videoID");
            errors.push("无法提取BVID");
        }
    }

    const userValidation = validatePrivateUserID(userID);
    if (!userValidation.pass) {
        invalidFields.push("userID");
        errors.push(userValidation.errorMessage);
    }
    const cidValidation = validateCid(cid);
    if (!cidValidation.pass) {
        invalidFields.push("cid");
        errors.push(cidValidation.errorMessage);
    }
    return invalidFields.length > 0 ? formatInvalidFields(invalidFields, errors) : CHECK_PASS;
}

export function validateSubmissionFields(segments: IncomingSegment[]): CheckResult {
    const invalidFields: string[] = [];
    const segmentKeys = new Set<string>();
    if (!Array.isArray(segments) || segments.length === 0) invalidFields.push("segments");

    for (const segment of segments) {
        const startTime = segment.segment[0];
        const endTime = segment.segment[1];
        if (!isStrictFiniteNumber(startTime) || !isStrictFiniteNumber(endTime)) invalidFields.push("segment time");
        if (typeof segment.description !== "string" || segment.description.length !== 0) invalidFields.push("segment description");

        const key = JSON.stringify([
            parseFloat(startTime), parseFloat(endTime), segment.category, segment.actionType, segment.description,
        ]);
        if (segmentKeys.has(key)) invalidFields.push("duplicate segments");
        segmentKeys.add(key);
    }
    return invalidFields.length > 0 ? formatInvalidFields(invalidFields, []) : CHECK_PASS;
}

export function validateSegmentRules(
    segment: IncomingSegment,
    videoDuration: number,
    isVIP: boolean,
    isTempVIP: boolean
): CheckResult {
    if (!segment || !segment.segment || segment.category === undefined) {
        return { pass: false, errorMessage: "One of your segments are invalid", errorCode: 400 };
    }
    if (!isCategoryEnabled(segment.category)) {
        return { pass: false, errorMessage: "Category doesn't exist.", errorCode: 400 };
    }
    if (!supportsCategoryAction(segment.category, segment.actionType)) {
        return { pass: false, errorMessage: "ActionType is not supported with this category.", errorCode: 400 };
    }

    const startTime = parseFloat(segment.segment[0]);
    const endTime = parseFloat(segment.segment[1]);
    if (
        !Number.isFinite(startTime)
        || !Number.isFinite(endTime)
        || startTime < 0
        || startTime > endTime
        || (videoDuration > 0 && (startTime > videoDuration || endTime > videoDuration))
        || (segment.actionType !== ActionType.Poi && segment.actionType !== ActionType.Full && startTime === endTime)
        || (segment.actionType === ActionType.Poi && startTime !== endTime)
        || (segment.actionType === ActionType.Full && (startTime !== 0 || endTime !== 0))
    ) {
        return {
            pass: false,
            errorMessage: "One of your segments times are invalid (too short, endTime before startTime, etc.)",
            errorCode: 400,
        };
    }
    if (!(isVIP || isTempVIP) && segment.actionType === ActionType.Poi && startTime < config.poiMinimumStartTime) {
        return { pass: false, errorMessage: "POI cannot be that early", errorCode: 400 };
    }
    const minimumDuration = getCategoryDefinition(segment.category).minimumSkipDuration;
    if (!(isVIP || isTempVIP) && segment.actionType === ActionType.Skip && endTime - startTime < minimumDuration) {
        return { pass: false, errorMessage: `Segments must be longer than ${minimumDuration} second long`, errorCode: 400 };
    }
    return CHECK_PASS;
}

export function exceedsSubmissionCoverage(ranges: number[][], duration: number): boolean {
    if (!duration) return false;
    const sorted = ranges.map((range) => [...range]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const merged: number[][] = [];
    for (const range of sorted) {
        const last = merged[merged.length - 1];
        if (!last || range[0] > last[1]) merged.push(range);
        else if (range[1] > last[1]) last[1] = range[1];
    }
    return merged.reduce((total, range) => total + range[1] - range[0], 0) > duration * 0.8;
}

export function formatInvalidFields(invalidFields: string[], errors: string[]): CheckResult {
    return {
        pass: false,
        errorMessage: `No valid ${invalidFields.join(", ")}.${errors.length > 0 ? ` ${errors.join(". ")}` : ""}`,
        errorCode: 400,
    };
}
