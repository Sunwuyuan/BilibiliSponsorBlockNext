import assert from "assert";
import sinon from "sinon";
import redis from "../../src/service/redis/redis";
import { acquireLock, AcquiredLock } from "../../src/service/redis/redisLock";
import { genRandom } from "../utils/getRandom";
import { invalidateSegmentCaches } from "../../src/service/segment/segmentCache";
import {
    reputationKey,
    skipSegmentGroupsKey,
    skipSegmentsHashKey,
    skipSegmentsKey,
    videoLabelsHashKey,
    videoLabelsKey,
} from "../../src/service/redis/redisKeys";
import { Service, VideoID, VideoIDHash } from "../../src/types/segments.model";
import { getHash } from "../../src/utils/HashCacheUtil";
import { UserID } from "../../src/types/user.model";

const delay = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

describe("redis concurrency and invalidation", () => {
    it("does not let an expired lock owner release a newer lock", async () => {
        const key = `lock-owner-${genRandom()}`;
        let secondLock: AcquiredLock | undefined;
        let thirdLock: AcquiredLock | undefined;

        const firstLock = await acquireLock(key, 25);
        assert.strictEqual(firstLock.status, true);

        try {
            await delay(60);
            secondLock = await acquireLock(key, 1000);
            assert.strictEqual(secondLock.status, true);

            if (firstLock.status) firstLock.unlock();
            await delay(20);

            thirdLock = await acquireLock(key, 1000);
            assert.strictEqual(thirdLock.status, false);
        } finally {
            if (secondLock?.status) secondLock.unlock();
            if (thirdLock?.status) thirdLock.unlock();
            await redis.del(key);
        }
    });

    it("fails open when Redis cannot acquire a lock", async () => {
        const setStub = sinon.stub(redis, "set").rejects(new Error("redis unavailable"));
        try {
            const lock = await acquireLock(`lock-outage-${genRandom()}`);

            assert.strictEqual(lock.status, true);
            if (lock.status) assert.doesNotThrow(() => lock.unlock());
        } finally {
            setStub.restore();
        }
    });

    it("does not repopulate the local cache from a read invalidated while in flight", async () => {
        const key = `in-flight-cache-${genRandom()}`;
        let resolveRead!: (value: string) => void;
        const delayedRead = new Promise<string>((resolve) => {
            resolveRead = resolve;
        });
        const getStub = sinon.stub(redis, "get").returns(delayedRead);
        let getRestored = false;

        try {
            const firstRead = redis.getWithCache(key);
            await redis.del(key);
            resolveRead("stale-value");
            assert.strictEqual(await firstRead, "stale-value");
            getStub.restore();
            getRestored = true;

            await redis.set(key, "fresh-value");
            assert.strictEqual(await redis.getWithCache(key), "fresh-value");
        } finally {
            if (!getRestored) getStub.restore();
            await redis.del(key);
        }
    });

    it("deletes every matching key when SCAN returns multiple pages", async () => {
        const prefix = `multi-page-delete-${genRandom()}`;
        const keys = Array.from({ length: 250 }, (_, index) => `${prefix}:${index}`);
        await Promise.all(keys.map((key) => redis.set(key, "value")));

        try {
            const deleted = await redis.delPattern(`${prefix}:*`);
            const remaining = (await Promise.all(keys.map((key) => redis.get(key)))).filter((value) => value !== null);

            assert.strictEqual(deleted, keys.length);
            assert.strictEqual(remaining.length, 0);
        } finally {
            await Promise.all(keys.map((key) => redis.del(key)));
        }
    });

    it("waits for every segment cache key to be invalidated", async () => {
        const videoID = `cache-invalidation-${genRandom()}` as VideoID;
        const cid = "1";
        const hashedVideoID = getHash(videoID, 1);
        const userID = `cache-user-${genRandom()}` as UserID;
        const keys = [
            skipSegmentsKey(videoID, Service.YouTube),
            skipSegmentsHashKey(hashedVideoID, Service.YouTube),
            skipSegmentGroupsKey(videoID, cid, Service.YouTube),
            videoLabelsKey(videoID, Service.YouTube),
            videoLabelsHashKey(hashedVideoID.substring(0, 4) as VideoIDHash, Service.YouTube),
            reputationKey(userID),
        ];
        await Promise.all(keys.map((key) => redis.set(key, "cached")));

        await invalidateSegmentCaches({
            videoID,
            cid,
            hashedVideoID,
            service: Service.YouTube,
            reputationUserID: userID,
        });

        assert.deepStrictEqual(
            await Promise.all(keys.map((key) => redis.get(key))),
            keys.map(() => null),
        );
    });
});
