import { db } from "../databases/databases";
import { Category, Service, VideoID, VideoIDHash } from "../types/segments.model";
import { UserID } from "../types/user.model";

export function countShadowBans(userID: UserID): Promise<{ userCount: number }> {
    return db.prepare(
        "get",
        `SELECT count(*) AS "userCount" FROM "shadowBannedUsers" WHERE "userID" = ?`,
        [userID]
    ) as Promise<{ userCount: number }>;
}

export function insertShadowBan(userID: UserID): Promise<void> {
    return db.prepare("run", `INSERT INTO "shadowBannedUsers" VALUES(?)`, [userID]) as Promise<void>;
}

export function deleteShadowBan(userID: UserID): Promise<void> {
    return db.prepare("run", `DELETE FROM "shadowBannedUsers" WHERE "userID" = ?`, [userID]) as Promise<void>;
}

export async function updateSubmissionShadowVisibility(categories: Category[], userID: UserID, visibility: number): Promise<void> {
    if (categories.length === 0) return;
    const placeholders = Array(categories.length).fill("?").join(",");
    await db.prepare(
        "run",
        `UPDATE "sponsorTimes" SET "shadowHidden" = ? WHERE "userID" = ? AND "category" IN (${placeholders})
        AND NOT EXISTS (SELECT "videoID", "category" FROM "lockCategories" WHERE
        "sponsorTimes"."videoID" = "lockCategories"."videoID"
        AND "sponsorTimes"."service" = "lockCategories"."service"
        AND "sponsorTimes"."category" = "lockCategories"."category")`,
        [visibility, userID, ...categories]
    );
}

export function findVideosSubmittedByUser(userID: UserID): Promise<{
    videoID: VideoID;
    hashedVideoID: VideoIDHash;
    service: Service;
    userID: UserID;
}[]> {
    return db.prepare(
        "all",
        `SELECT "videoID", "hashedVideoID", "service", "userID" FROM "sponsorTimes" WHERE "userID" = ?`,
        [userID]
    ) as Promise<{ videoID: VideoID; hashedVideoID: VideoIDHash; service: Service; userID: UserID }[]>;
}
