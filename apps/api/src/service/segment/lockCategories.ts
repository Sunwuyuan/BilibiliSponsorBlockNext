import { getCategoryNames } from "../../config/categories";
import { deleteCategoryLocks } from "../../dao/lockCategoryRepository";
import { ActionType, Category, Service, VideoID } from "../../types/segments.model";

export function removeCategoryLocks(
    videoID: VideoID,
    categories: Category[] = getCategoryNames(),
    actionTypes: ActionType[] = [ActionType.Skip, ActionType.Mute],
    service: Service = Service.YouTube,
    cids?: string[],
): Promise<void> {
    return deleteCategoryLocks(videoID, categories, actionTypes, service, cids);
}
