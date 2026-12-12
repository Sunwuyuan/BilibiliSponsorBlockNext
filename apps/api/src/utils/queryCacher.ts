import { config } from "../config";
import { Service, VideoID, VideoIDHash } from "../types/segments.model";
import { Feature, HashedUserID } from "../types/user.model";
import { Logger } from "../utils/logger";
import redis, { TooManyActiveConnectionsError } from "../service/redis/redis";
import {
    portVideoByHashCacheKey,
    portVideoCacheKey,
    ratingHashKey,
    userFeatureKey,
} from "../service/redis/redisKeys";
import { getHash } from "./HashCacheUtil";

async function get<T>(fetchFromDB: () => Promise<T>, key: string, ttl = 0): Promise<T> {
    try {
        const reply = await redis.getWithCache(key);
        if (reply) {
            Logger.debug(`Got data from redis: ${reply}`);

            return JSON.parse(reply);
        }
    } catch (e) {
        if (e instanceof TooManyActiveConnectionsError) {
            throw e;
        }
    }

    const data = await fetchFromDB();

    if (ttl >= 0) {
        redis.setExWithCache(key, ttl || config.redis?.expiryTime, JSON.stringify(data)).catch((err) => Logger.error(err));
    } else {
        redis.setWithCache(key, JSON.stringify(data)).catch((err) => Logger.error(err));
    }

    return data;
}

async function getTraced<T>(
    fetchFromDB: () => Promise<T>,
    key: string
): Promise<{
    data: T;
    startTime: number;
    dbStartTime?: number;
    endTime: number;
}> {
    const startTime = Date.now();

    try {
        const reply = await redis.getWithCache(key);
        if (reply) {
            Logger.debug(`Got data from redis: ${reply}`);

            return {
                data: JSON.parse(reply),
                startTime: startTime,
                endTime: Date.now(),
            };
        }
    } catch (e) {
        if (e instanceof TooManyActiveConnectionsError) {
            throw e;
        }
    }

    const dbStartTime = Date.now();
    const data = await fetchFromDB();

    redis.setExWithCache(key, config.redis?.expiryTime, JSON.stringify(data)).catch((err) => Logger.error(err));

    return {
        data,
        startTime: startTime,
        dbStartTime: dbStartTime,
        endTime: Date.now(),
    };
}

/**
 * Gets from redis for all specified values and splits the result before adding it to redis cache
 */
async function getAndSplit<T, U extends string>(
    fetchFromDB: (values: U[]) => Promise<Array<T>>,
    keyGenerator: (value: U) => string,
    splitKey: string,
    values: U[]
): Promise<Array<T>> {
    const cachedValues = await Promise.all(
        values.map(async (value) => {
            const key = keyGenerator(value);
            try {
                const reply = await redis.get(key);
                if (reply) {
                    Logger.debug(`Got data from redis: ${reply}`);

                    return {
                        value,
                        result: JSON.parse(reply),
                    };
                }
            } catch (e) {} //eslint-disable-line no-empty

            return {
                value,
                result: null,
            };
        })
    );

    const valuesToBeFetched = cachedValues.filter((cachedValue) => cachedValue.result === null).map((cachedValue) => cachedValue.value);

    let data: Array<T> = [];
    if (valuesToBeFetched.length > 0) {
        data = await fetchFromDB(valuesToBeFetched);

        void new Promise(() => {
            const newResults: Record<string, T[]> = {};
            for (const item of data) {
                const splitValue = (item as unknown as Record<string, string>)[splitKey];
                const key = keyGenerator(splitValue as unknown as U);
                newResults[key] ??= [];
                newResults[key].push(item);
            }

            for (const value of valuesToBeFetched) {
                // If it wasn't in the result, cache it as blank
                newResults[keyGenerator(value)] ??= [];
            }

            for (const key in newResults) {
                redis.setEx(key, config.redis?.expiryTime, JSON.stringify(newResults[key])).catch((err) => Logger.error(err));
            }
        });
    }

    return data.concat(...(cachedValues.map((cachedValue) => cachedValue.result).filter((result) => result !== null) || []));
}

function clearKey(key: string): void {
    redis.del(key).catch((err) => Logger.error(err));
}

async function getKeyLastModified(key: string): Promise<Date> {
    if (!config.redis?.enabled) return Promise.reject("ETag - Redis not enabled");
    return await redis
        .getWithCache(key)
        .then((value) => {
            if (value === null) return null;
            const contentVersion = Number.parseInt(getHash(value, 1).substring(0, 12), 16);
            return new Date(contentVersion);
        })
        .catch(() => Promise.reject("ETag - Redis error"));
}

function clearRatingCache(videoInfo: { hashedVideoID: VideoIDHash; service: Service }): void {
    if (videoInfo) {
        redis.del(ratingHashKey(videoInfo.hashedVideoID, videoInfo.service)).catch((err) => Logger.error(err));
    }
}

function clearFeatureCache(userID: HashedUserID, feature: Feature): void {
    redis.del(userFeatureKey(userID, feature)).catch((err) => Logger.error(err));
}

function clearPortVideoCache(videoID: VideoID, prefix: string): void {
    redis.del(portVideoCacheKey(videoID)).catch((err) => Logger.error(err));
    redis.del(portVideoByHashCacheKey(prefix)).catch((err) => Logger.error(err));
    redis.del(`updatePortSegment:${videoID}`).catch((err) => Logger.error(err));
}

export const QueryCacher = {
    get,
    getTraced,
    getAndSplit,
    clearKey,
    getKeyLastModified,
    clearRatingCache,
    clearFeatureCache,
    clearPortVideoCache,
};
