import {
    countShadowBans,
    deleteShadowBan,
    findVideosSubmittedByUser,
    insertShadowBan,
    updateSubmissionShadowVisibility,
} from "../../dao/shadowBanRepository";
import { Category } from "../../types/segments.model";
import { UserID } from "../../types/user.model";
import { invalidateSegmentCaches } from "./segmentCache";

async function updateOldSubmissions(categories: Category[], userID: UserID, visibility: number): Promise<void> {
    await updateSubmissionShadowVisibility(categories, userID, visibility);
    const videos = await findVideosSubmittedByUser(userID);
    await Promise.all(
        videos.map((video) => invalidateSegmentCaches({ ...video, reputationUserID: video.userID }))
    );
}

export async function setUserShadowBan(
    userID: UserID,
    enabled: boolean,
    updateOldSubmissionsEnabled: boolean,
    visibility: number,
    categories: Category[]
): Promise<number> {
    const { userCount } = await countShadowBans(userID);
    if (enabled && userCount === 0) {
        await insertShadowBan(userID);
        if (updateOldSubmissionsEnabled) await updateOldSubmissions(categories, userID, visibility);
    } else if (enabled && userCount > 0) {
        if (updateOldSubmissionsEnabled) await updateOldSubmissions(categories, userID, visibility);
        else return 409;
    } else if (!enabled && userCount > 0) {
        if (updateOldSubmissionsEnabled) await updateOldSubmissions(categories, userID, 0);
        await deleteShadowBan(userID);
    } else {
        return 400;
    }
    return 200;
}
