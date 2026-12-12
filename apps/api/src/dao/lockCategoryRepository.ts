import { db } from "../databases/databases";
import { ActionType, Category, Service, VideoID } from "../types/segments.model";

export interface CategoryLock {
    category: Category;
    actionType: ActionType;
    reason: string;
}

export function findCategoryLocks(videoID: VideoID, service: Service): Promise<CategoryLock[]> {
    return db.prepare(
        "all",
        `SELECT "category", "actionType", "reason" FROM "lockCategories" WHERE "videoID" = ? AND "service" = ?`,
        [videoID, service]
    ) as Promise<CategoryLock[]>;
}

export async function deleteCategoryLocks(
    videoID: VideoID,
    categories: Category[],
    actionTypes: ActionType[],
    service: Service
): Promise<void> {
    const categoryPlaceholders = Array(categories.length).fill("?").join(",");
    const actionTypePlaceholders = Array(actionTypes.length).fill("?").join(",");
    await db.prepare(
        "run",
        `DELETE FROM "lockCategories" WHERE "videoID" = ? AND "service" = ?
        AND "category" IN (${categoryPlaceholders}) AND "actionType" IN (${actionTypePlaceholders})`,
        [videoID, service, ...categories, ...actionTypes]
    );
}
