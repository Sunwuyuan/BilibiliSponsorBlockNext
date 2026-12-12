import { config } from "../../config";
import { isCategoryEnabled, supportsCategoryAction } from "../../config/categories";
import { QueryExecutor, withTransaction } from "../../databases/transaction";
import { updateSegmentVideoDuration } from "../../dao/segmentRepository";
import { getVideoDetails } from "../api/getVideoDetails";
import {
    addCategoryVote,
    addSubmissionCategoryBaseline,
    approveSegment,
    findActiveVoteWarnings,
    findCategoryVote,
    findExistingVote,
    findSegmentForVote,
    findSubmissionVoteInfo,
    findUserCategoryVote,
    hasEligibleSubmission,
    hasVoteFromSameIP,
    incrementSegmentVotes,
    isCategoryLocked,
    isSegmentCategoryLocked,
    savePrivateCategoryVote,
    savePrivateVote,
    subtractCategoryVote,
    unhideSegment,
    unlockSegment,
    updateSegmentCategory,
} from "../../dao/voteRepository";
import { ActionType, Category, DBSegment, HashedIP, IPAddress, SegmentUUID, VideoDuration } from "../../types/segments.model";
import { HashedUserID, UserID } from "../../types/user.model";
import { getHashCache } from "../../utils/HashCacheUtil";
import { Logger } from "../../utils/logger";
import { checkBanStatus } from "../checkBan";
import { acquireLock } from "../redis/redisLock";
import { invalidateSegmentCaches } from "../segment/segmentCache";
import { hideStaleSegmentsAfterVote } from "../segment/videoDuration";
import { isUserTempVIP, isUserVIP } from "../VIPUserService";
import { getPrivilegedVoteIncrement, getStoredVoteIncrement, getVoteIncrement, shouldChangeCategory } from "./votePolicy";

export interface VoteResult {
    status: number;
    message?: string;
    json?: unknown;
}

interface VoteOutcome extends VoteResult {
    changed?: boolean;
    checkDuration?: boolean;
}

async function voteForCategory(
    UUID: SegmentUUID,
    segment: DBSegment,
    userID: HashedUserID,
    isVIP: boolean,
    isTempVIP: boolean,
    isOwnSubmission: boolean,
    category: Category,
    hashedIP: HashedIP,
    connection?: QueryExecutor,
): Promise<VoteOutcome> {
    const previousVote = await findUserCategoryVote(UUID, userID, connection);
    if (previousVote?.category === category) return { status: 200 };

    if (!supportsCategoryAction(category, segment.actionType) || segment.actionType === ActionType.Full) {
        return { status: 400, message: `Not allowed to change to ${category} when for segment of type ${segment.actionType}` };
    }
    if (!isCategoryEnabled(category)) return { status: 400, message: "Category doesn't exist." };
    if (!isVIP && (Boolean(segment.locked) || (await isCategoryLocked(segment.videoID, segment.service, category, connection)))) {
        return { status: 200 };
    }

    const nextCategoryInfo = await findCategoryVote(UUID, category, connection);
    const voteAmount = isVIP || isTempVIP ? 500 : 1;
    const timeSubmitted = Date.now();
    await addCategoryVote(UUID, category, voteAmount, connection);

    if (previousVote?.votes > 0) await subtractCategoryVote(UUID, previousVote.category, voteAmount, connection);
    await savePrivateCategoryVote(Boolean(previousVote?.votes), UUID, userID, hashedIP, category, timeSubmitted, connection);

    const currentCategoryInfo = await findCategoryVote(UUID, segment.category, connection);
    const submissionInfo = await findSubmissionVoteInfo(UUID, connection);
    const isSubmissionVIP = submissionInfo && (await isUserVIP(submissionInfo.userID, connection));
    const currentCategoryCount = currentCategoryInfo?.votes ?? (isSubmissionVIP ? 10000 : 1);
    if (!currentCategoryInfo && submissionInfo) {
        await addSubmissionCategoryBaseline(UUID, segment.category, currentCategoryCount, submissionInfo, connection);
    }

    const nextCategoryCount = (nextCategoryInfo?.votes || 0) + voteAmount;
    if (shouldChangeCategory(isVIP || isTempVIP, isOwnSubmission, nextCategoryCount, currentCategoryCount, submissionInfo?.votes ?? 0)) {
        await updateSegmentCategory(UUID, category, connection);
    }

    return { status: 200, changed: true };
}

export async function voteSegment(
    ip: IPAddress,
    UUID: SegmentUUID,
    paramUserID: UserID,
    type: number,
    category?: Category,
    verifiedUserID?: HashedUserID,
): Promise<VoteResult> {
    if (!UUID || !paramUserID || !(type !== undefined || category) || (type !== undefined && category !== undefined)) {
        return { status: 400 };
    }
    if (paramUserID.length < config.minUserIDLength) return { status: 200 };

    const originalType = type;
    const nonAnonUserID = verifiedUserID || ((await getHashCache(paramUserID)) as HashedUserID);
    let voteUserID = (await getHashCache(
        verifiedUserID ? `bsb-signed-vote:${verifiedUserID}:${UUID}` : paramUserID + UUID,
    )) as HashedUserID;
    const hashedIP = (await getHashCache(ip + config.globalSalt)) as HashedIP;
    const lock = await acquireLock(`voteOnSponsorTime:${UUID}.${nonAnonUserID}`);
    if (!lock.status) return { status: 429, message: "Vote already in progress" };

    try {
        let segment = await findSegmentForVote(UUID);
        if (!segment) return { status: 404 };

        const isTempVIP = await isUserTempVIP(nonAnonUserID, segment.videoID);
        const isVIP = await isUserVIP(nonAnonUserID);
        const isBanned = await checkBanStatus(nonAnonUserID, hashedIP);
        const isOwnSubmission = nonAnonUserID === segment.userID;
        if (type === 10 || type === 11) return { status: 400 };

        const warnings = await findActiveVoteWarnings(nonAnonUserID, Date.now() - config.hoursAfterWarningExpires * 3600000);
        if (warnings.length >= config.maxNumberOfActiveWarnings) {
            const warningReason = warnings[0]?.reason;
            return {
                status: 403,
                message:
                    "Vote rejected due to a tip from a moderator. This means that we noticed you were making some common mistakes that are not malicious, and we just want to clarify the rules. " +
                    "Could you please send a message in Matrix so we can further help you?" +
                    `${warningReason.length > 0 ? ` Tip message: '${warningReason}'` : ""}`,
            };
        }
        if (isBanned) return { status: 200 };

        // Fetch remote metadata before taking the database row lock.
        const durationDetails = isVIP && type === 1 ? await getVideoDetails(segment.videoID, true) : null;
        const outcome = await withTransaction(async (connection): Promise<VoteOutcome> => {
            segment = await findSegmentForVote(UUID, connection);
            if (!segment) return { status: 404 };

            if (type === undefined && category) {
                return await voteForCategory(
                    UUID,
                    segment,
                    nonAnonUserID,
                    isVIP,
                    isTempVIP,
                    isOwnSubmission,
                    category,
                    hashedIP,
                    connection,
                );
            }

            let blockVote = false;
            if (!isVIP && (type !== 1 || segment.votes <= -2)) {
                blockVote = Boolean(segment.locked) || (await isSegmentCategoryLocked(segment, connection));
            }

            if (
                !Number.isNaN(type) &&
                segment.votes <= -2 &&
                segment.actionType !== ActionType.Full &&
                !(isVIP || isTempVIP || isOwnSubmission)
            ) {
                if (type === 1)
                    return { status: 403, message: "Not allowed to upvote segment with too many downvotes unless you are VIP." };
                if (type === 0) return { status: 200 };
            }

            const previousVote = await findExistingVote(voteUserID, UUID, connection, nonAnonUserID);
            if (previousVote?.userID) voteUserID = previousVote.userID;
            const requestedIncrement = getVoteIncrement(type);
            if (requestedIncrement === null) return { status: 400 };

            const previousIncrement = getStoredVoteIncrement(previousVote?.type);
            const increment = getPrivilegedVoteIncrement(
                requestedIncrement,
                segment.votes,
                previousIncrement,
                isVIP || isTempVIP || isOwnSubmission,
            );
            if (increment !== requestedIncrement) type = increment;

            const ableToVote =
                isVIP ||
                isTempVIP ||
                (!(isOwnSubmission && increment > 0 && previousIncrement >= 0) &&
                    !blockVote &&
                    (await hasEligibleSubmission(nonAnonUserID, segment.category, connection)) &&
                    !(await hasVoteFromSameIP(UUID, hashedIP, voteUserID, connection)));

            if (ableToVote) {
                await savePrivateVote(Boolean(previousVote), UUID, voteUserID, hashedIP, type, nonAnonUserID, originalType, connection);
                await incrementSegmentVotes(UUID, increment - previousIncrement, connection);

                if (isTempVIP && increment > 0) await unhideSegment(UUID, connection);
                if (isVIP && increment > 0) {
                    const duration = durationDetails?.page.find((page) => page.cid == segment.cid)?.duration as VideoDuration;
                    if (duration > 0 && Math.abs(segment.videoDuration - duration) > 2) {
                        await updateSegmentVideoDuration(UUID, duration, connection);
                    }
                    await approveSegment(UUID, connection);
                } else if (isVIP && increment <= 0) {
                    await unlockSegment(UUID, connection);
                }
            }

            return { status: 200, changed: ableToVote, checkDuration: originalType <= 0 };
        });

        const { changed, checkDuration, ...result } = outcome;
        if (changed) {
            await invalidateSegmentCaches({ ...segment, reputationUserID: segment.userID }).catch((error) =>
                Logger.error(`Vote cache invalidation failed: ${error}`),
            );
        }
        if (checkDuration) {
            hideStaleSegmentsAfterVote(UUID).catch((error) => Logger.error(`checkVideoDuration: ${error}`));
        }
        return result;
    } catch (error) {
        Logger.error(error as string);
        return { status: 500, json: { error: "Internal error creating segment vote" } };
    } finally {
        lock.unlock();
    }
}
