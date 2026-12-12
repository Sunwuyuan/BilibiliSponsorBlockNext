import { db } from "../databases/databases";
import { userFeatureKey } from "../service/redis/redisKeys";
import { Category } from "../types/segments.model";
import { Feature, HashedUserID } from "../types/user.model";
import { QueryCacher } from "./queryCacher";

interface CanSubmitResult {
    canSubmit: boolean;
    reason: string;
}

export function canSubmit(userID: HashedUserID, category: Category): CanSubmitResult {
    switch (category) {
        default:
            return {
                canSubmit: true,
                reason: "",
            };
    }
}

export async function hasFeature(userID: HashedUserID, feature: Feature): Promise<boolean> {
    return await QueryCacher.get(
        async () => {
            const result = await db.prepare(
                "get",
                'SELECT "feature" from "userFeatures" WHERE "userID" = ? AND "feature" = ?',
                [userID, feature],
                { useReplica: true },
            );
            return !!result;
        },
        userFeatureKey(userID, feature),
    );
}
