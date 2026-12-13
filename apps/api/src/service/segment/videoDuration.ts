import { findCategoryLocks, CategoryLock } from "../../dao/lockCategoryRepository";
import {
    findLatestVisibleSubmission,
    findPreviousVisibleSubmissions,
    findSegmentDurationContext,
    hideSegmentsSubmittedThrough,
    hideStaleDurationSegments,
} from "../../dao/segmentRepository";
import { VideoDetail, getVideoDetails } from "../api/getVideoDetails";
import { SegmentUUID, Service, VideoDuration, VideoID } from "../../types/segments.model";
import { durationEquals } from "../../utils/durationUtil";
import { Logger } from "../../utils/logger";
import { invalidateSegmentCaches } from "./segmentCache";
import { removeCategoryLocks } from "./lockCategories";

export interface SubmissionVideoContext {
    videoDuration: VideoDuration;
    videoDetails: VideoDetail;
    lockedCategories: CategoryLock[];
}

function differsFromEveryPreviousDuration(previous: { videoDuration: VideoDuration }[], officialDuration: VideoDuration): boolean {
    return (
        officialDuration > 0 &&
        previous.length > 0 &&
        !previous.some((submission) => Math.abs(officialDuration - submission.videoDuration) < 2)
    );
}

export async function syncVideoDurationForSubmission(
    videoID: VideoID,
    cid: string,
    service: Service,
    submittedDuration: VideoDuration,
): Promise<SubmissionVideoContext | null> {
    const previousSubmissions = await findPreviousVisibleSubmissions(videoID, cid, service);
    const clientSuggestsChange =
        submittedDuration > 0 &&
        previousSubmissions.length > 0 &&
        !previousSubmissions.some((submission) => Math.abs(submittedDuration - submission.videoDuration) < 2);
    const videoDetails = await getVideoDetails(videoID, !submittedDuration || previousSubmissions.length === 0 || clientSuggestsChange);
    if (!videoDetails) return null;
    const page = videoDetails.page.find((entry) => entry.cid == cid);
    if (!page) return null;

    const officialDuration = (page.duration || 0) as VideoDuration;
    let videoDuration = submittedDuration;
    if (!submittedDuration || (officialDuration && !durationEquals(submittedDuration, officialDuration))) {
        videoDuration = officialDuration;
    }

    if (differsFromEveryPreviousDuration(previousSubmissions, officialDuration)) {
        try {
            await hideStaleDurationSegments(videoID, cid, service, officialDuration);
            await removeCategoryLocks(videoID, undefined, undefined, service, videoDetails.page.length === 1 ? [cid, ""] : [cid]);
        } finally {
            await invalidateSegmentCaches({ videoID, cid, service });
        }
    }

    return { videoDuration, videoDetails, lockedCategories: await findCategoryLocks(videoID, service, cid) };
}

export async function hideStaleSegmentsAfterVote(UUID: SegmentUUID): Promise<void> {
    const segment = await findSegmentDurationContext(UUID);
    if (!segment) return;
    const videoDetails = await getVideoDetails(segment.videoID, true);
    const officialDuration = videoDetails?.page.find((page) => page.cid == segment.cid)?.duration as VideoDuration;
    if (!officialDuration) return;

    const latestSubmission = await findLatestVisibleSubmission(segment.videoID, segment.cid, segment.service);
    if (latestSubmission && Math.abs(latestSubmission.videoDuration - officialDuration) > 2) {
        Logger.info(`Video duration changed for ${segment.videoID} from ${latestSubmission.videoDuration} to ${officialDuration}`);
        try {
            await hideSegmentsSubmittedThrough(segment.videoID, segment.cid, segment.service, latestSubmission.timeSubmitted);
            await removeCategoryLocks(
                segment.videoID,
                undefined,
                undefined,
                segment.service,
                videoDetails.page.length === 1 ? [segment.cid, ""] : [segment.cid],
            );
        } finally {
            await invalidateSegmentCaches({ videoID: segment.videoID, cid: segment.cid, service: segment.service });
        }
    }
}
