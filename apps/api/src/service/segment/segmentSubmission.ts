import { config } from "../../config";
import { getCategoryDefinition, isCategoryEnabled } from "../../config/categories";
import { withTransaction } from "../../databases/transaction";
import { CategoryLock } from "../../dao/lockCategoryRepository";
import {
    findActiveSubmissionWarnings,
    findDuplicateSegment,
    findUserSubmittedTimes,
    insertPrivateSubmission,
    insertSubmittedSegment,
} from "../../dao/submissionRepository";
import { saveVideoInfo } from "../../dao/videoInfo";
import { ActionType, Category, HashedIP, IPAddress, SegmentUUID, VideoIDHash } from "../../types/segments.model";
import { HashedUserID } from "../../types/user.model";
import { getHash, getHashCache } from "../../utils/HashCacheUtil";
import { getSubmissionUUID } from "../../utils/getSubmissionUUID";
import { Logger } from "../../utils/logger";
import { canSubmit } from "../../utils/permissions";
import { getVideoDetails } from "../api/getVideoDetails";
import { checkBanStatus } from "../checkBan";
import { acquireLock } from "../redis/redisLock";
import { getReputation } from "../reputationService";
import { isUserTempVIP, isUserVIP } from "../VIPUserService";
import { voteSegment } from "../vote/voteService";
import { invalidateSegmentCaches } from "./segmentCache";
import { SubmissionInput } from "./submitSegmentInput";
import {
    CheckResult,
    CHECK_PASS,
    exceedsSubmissionCoverage,
    formatInvalidFields,
    validateSegmentRules,
    validateSubmissionFields,
    validateSubmissionIdentity,
} from "./submissionValidation";
import { syncVideoDurationForSubmission } from "./videoDuration";

export interface SubmissionResult {
    status: number;
    message?: string;
    json?: unknown;
}

async function checkSubmissionPermissions(input: SubmissionInput, userID: HashedUserID): Promise<CheckResult> {
    const invalidFields: string[] = [];
    const errors: string[] = [];
    for (const segment of input.segments) {
        const permission = await canSubmit(userID, segment.category);
        if (!permission.canSubmit) {
            Logger.warn(
                `Rejecting submission due to lack of permissions for category ${segment.category}: ${segment.segment} ${userID} ${input.videoID} ${input.videoDuration} ${input.userAgent}`,
            );
            invalidFields.push(`permission to submit ${segment.category}`);
            errors.push(permission.reason);
        }
    }
    return invalidFields.length > 0 ? formatInvalidFields(invalidFields, errors) : CHECK_PASS;
}

async function checkActiveWarning(userID: HashedUserID): Promise<CheckResult> {
    const warnings = (await findActiveSubmissionWarnings(userID, Date.now() - config.hoursAfterWarningExpires * 3600000)).sort(
        (a, b) => (b?.reason?.length ?? 0) - (a?.reason?.length ?? 0),
    );
    if (warnings.length < config.maxNumberOfActiveWarnings) return CHECK_PASS;

    const defaultMessage =
        "Submission rejected due to a tip from a moderator. This means that we noticed you were making some common mistakes" +
        " that are not malicious, and we just want to clarify the rules. " +
        "Could you please send a message in matrix.to/#/#sponsor:ajay.app so we can further help you? " +
        `Your userID is ${userID}.`;
    return {
        pass: false,
        errorMessage: defaultMessage + (warnings[0]?.reason?.length > 0 ? `\n\nTip message: '${warnings[0].reason}'` : ""),
        errorCode: 403,
    };
}

function lockedCategoryError(lock: CategoryLock, category: Category): CheckResult {
    return {
        pass: false,
        errorCode: 403,
        errorMessage:
            `Users have voted that all the segments required for this video have already been submitted for the following category: ` +
            `'${category}'\n` +
            `${lock.reason?.length !== 0 ? `\nReason: '${lock.reason}'\n` : ""}` +
            `You may need to refresh if you don't see the segments.\n` +
            `${
                category === "sponsor"
                    ? "\nMaybe the segment you are submitting is a different category that you have not enabled and is not a sponsor. " +
                      "Categories that aren't sponsor, such as self-promotion can be enabled in the options.\n"
                    : ""
            }` +
            `\nIf you believe this is incorrect, please contact someone on chat.sponsor.ajay.app or matrix.to/#/#sponsor:ajay.app`,
    };
}

async function findSegmentsToIgnore(
    input: SubmissionInput,
    cid: string,
    rawIP: IPAddress,
    isVIP: boolean,
    isTempVIP: boolean,
    lockedCategories: CategoryLock[],
    videoDuration: number,
    userID: HashedUserID,
): Promise<{ ignored: Set<number>; error?: CheckResult }> {
    const ignored = new Set<number>();
    for (let index = 0; index < input.segments.length; index++) {
        const segment = input.segments[index];
        if (!isCategoryEnabled(segment.category)) {
            return { ignored, error: { pass: false, errorMessage: "Category doesn't exist.", errorCode: 400 } };
        }

        const lock = lockedCategories.find((entry) => segment.category === entry.category && segment.actionType === entry.actionType);
        if (!isVIP && lock) {
            await invalidateSegmentCaches({
                videoID: input.videoID,
                cid,
                service: input.service,
                reputationUserID: userID,
            });
            Logger.warn(
                `Caught a submission for a locked category. userID: '${userID}', videoID: '${input.videoID}', category: '${segment.category}', times: ${segment.segment}`,
            );
            return { ignored, error: lockedCategoryError(lock, segment.category) };
        }

        const ruleResult = validateSegmentRules(segment, videoDuration, isVIP, isTempVIP);
        if (!ruleResult.pass) return { ignored, error: ruleResult };

        const duplicate = await findDuplicateSegment(
            input.videoID,
            cid,
            input.service,
            parseFloat(segment.segment[0]),
            parseFloat(segment.segment[1]),
            segment.category,
            segment.actionType,
            segment.description,
        );
        if (duplicate) {
            ignored.add(index);
            if (segment.actionType === ActionType.Full) {
                await voteSegment(rawIP, duplicate.UUID, input.userID, 1, undefined, input.verifiedUserID);
            }
        }
    }

    if (input.segments.every((segment, index) => ignored.has(index) && segment.actionType !== ActionType.Full)) {
        return { ignored, error: { pass: false, errorMessage: "该片段已经被提交！", errorCode: 409 } };
    }
    return { ignored };
}

async function checkAutoModerator(
    input: SubmissionInput,
    userID: HashedUserID,
    cid: string,
    officialDuration: number,
): Promise<CheckResult> {
    const submittedRanges = input.segments
        .filter((segment) => !getCategoryDefinition(segment.category)?.excludeFromCoverage)
        .map((segment) => [parseFloat(segment.segment[0]), parseFloat(segment.segment[1])]);
    const previousRanges = (await findUserSubmittedTimes(userID, input.videoID, cid, input.service)).map((segment) => [
        parseFloat(segment.startTime),
        parseFloat(segment.endTime),
    ]);
    const duration = officialDuration || input.videoDuration;

    if (exceedsSubmissionCoverage([...submittedRanges, ...previousRanges], duration)) {
        return {
            pass: false,
            errorCode: 403,
            errorMessage: "Submissions rejected: 您提交的片段总长度超过了视频的80%。 If this is an issue, contact a moderator.",
        };
    }
    return CHECK_PASS;
}

export async function submitSegments(input: SubmissionInput, rawIP: IPAddress): Promise<SubmissionResult> {
    const userID = input.verifiedUserID || ((await getHashCache(input.userID)) as HashedUserID);
    let cid = input.cid;
    if (!cid) {
        const videoDetails = await getVideoDetails(input.videoID, true);
        if (!videoDetails) return { status: 400, message: "视频不存在" };
        if (videoDetails.page.length > 1) return { status: 400, message: "暂不支持分P视频提交" };
        cid = videoDetails.page[0].cid;
    }

    const identity = validateSubmissionIdentity(input.videoID, cid, input.userID, input.service);
    if (!identity.pass) return { status: identity.errorCode, message: identity.errorMessage };

    const lock = await acquireLock(`postSkipSegment:${input.videoID}.${cid}`);
    if (!lock.status) return { status: 429, message: "已有进行中的提交！" };

    try {
        const videoContext = await syncVideoDurationForSubmission(input.videoID, cid, input.service, input.videoDuration);
        if (!videoContext) return { status: 400, message: "cid有误！请刷新页面再试" };

        const fieldValidation = validateSubmissionFields(input.segments);
        if (!fieldValidation.pass) return { status: fieldValidation.errorCode, message: fieldValidation.errorMessage };
        const permissionValidation = await checkSubmissionPermissions(input, userID);
        if (!permissionValidation.pass) return { status: permissionValidation.errorCode, message: permissionValidation.errorMessage };

        const warning = await checkActiveWarning(userID);
        if (!warning.pass) {
            Logger.warn(
                `Caught a submission for a warned user. userID: '${userID}', videoID: '${input.videoID}', category: '${input.segments.map((segment) => segment.category).join(" ")}', times: ${input.segments.map((segment) => segment.segment).join(" ")}`,
            );
            return { status: warning.errorCode, message: warning.errorMessage };
        }

        const isVIP = await isUserVIP(userID);
        const isTempVIP = await isUserTempVIP(userID, input.videoID, videoContext.videoDetails);
        const duplicateResult = await findSegmentsToIgnore(
            input,
            cid,
            rawIP,
            isVIP,
            isTempVIP,
            videoContext.lockedCategories,
            videoContext.videoDuration || input.videoDuration,
            userID,
        );
        if (duplicateResult.error) {
            return { status: duplicateResult.error.errorCode, message: duplicateResult.error.errorMessage };
        }

        if (!(isVIP || isTempVIP)) {
            const officialDuration = videoContext.videoDetails.page.find((page) => page.cid == cid)?.duration;
            const autoModerator = await checkAutoModerator(input, userID, cid, officialDuration);
            if (!autoModerator.pass) return { status: autoModerator.errorCode, message: autoModerator.errorMessage };
        }

        const hashedIP = (await getHashCache(rawIP + config.globalSalt)) as HashedIP;
        const isBanned = await checkBanStatus(userID, hashedIP);
        const reputation = await getReputation(userID);
        const timeSubmitted = Date.now();
        const hashedVideoID = getHash(input.videoID, 1) as VideoIDHash;
        const newSegments: { UUID: SegmentUUID; category: Category; segment: string[] }[] = [];

        await saveVideoInfo(videoContext.videoDetails);
        await withTransaction(async (connection) => {
            for (let index = 0; index < input.segments.length; index++) {
                const segment = input.segments[index];
                if (duplicateResult.ignored.has(index) || (isBanned && segment.actionType === ActionType.Full)) continue;

                const UUID = getSubmissionUUID(
                    input.videoID,
                    cid,
                    segment.category,
                    segment.actionType,
                    segment.description,
                    userID,
                    parseFloat(segment.segment[0]),
                    parseFloat(segment.segment[1]),
                    input.service,
                ) as unknown as SegmentUUID;
                await insertSubmittedSegment(
                    {
                        videoID: input.videoID,
                        cid,
                        startTime: parseFloat(segment.segment[0]),
                        endTime: parseFloat(segment.segment[1]),
                        UUID,
                        userID,
                        timeSubmitted,
                        category: segment.category,
                        actionType: segment.actionType,
                        service: input.service,
                        videoDuration: videoContext.videoDuration,
                        reputation,
                        shadowHidden: isBanned ? 1 : 0,
                        hashedVideoID,
                        userAgent: input.userAgent,
                        description: segment.description,
                    },
                    connection,
                );
                await insertPrivateSubmission(input.videoID, cid, hashedIP, timeSubmitted, input.service, connection);
                newSegments.push({ UUID, category: segment.category, segment: segment.segment });
            }
        });
        if (newSegments.length > 0) {
            await invalidateSegmentCaches({
                videoID: input.videoID,
                cid,
                hashedVideoID,
                service: input.service,
                reputationUserID: userID,
            }).catch((error) => Logger.error(`Submission cache invalidation failed: ${error}`));
        }

        return { status: 200, json: newSegments };
    } catch (error) {
        Logger.error(error as string);
        return { status: 500 };
    } finally {
        lock.unlock();
    }
}
