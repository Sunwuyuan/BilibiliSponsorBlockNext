import { getSubmissionUUID } from "../../src/utils/getSubmissionUUID";
import assert from "assert";
import { ActionType, VideoID, Service, Category } from "../../src/types/segments.model";
import { HashedUserID } from "../../src/types/user.model";
import { getHash } from "../../src/utils/HashCacheUtil";
import { HashedValue } from "../../src/types/hash.model";
import { genAnonUser } from "../utils/genUser";
import { genRandomValue } from "../utils/getRandom";

function testHash(segment: segment, version: number): HashedValue {
    const manualHash = getHash(JSON.stringify(Object.values(segment)), 1) as HashedValue;
    const generatedHash = getSubmissionUUID(
        segment.videoID,
        segment.cid,
        segment.category,
        segment.actionType,
        segment.description,
        segment.userID,
        segment.startTime,
        segment.endTime,
        segment.service,
    );
    assert.strictEqual(version, Number(generatedHash.at(-1)), "version should match passed in version");
    assert.strictEqual(`${manualHash}${version}`, generatedHash);
    return generatedHash;
}

interface segment {
    videoID: VideoID;
    cid: string;
    startTime: number;
    endTime: number;
    userID: HashedUserID;
    description: string;
    category: Category;
    actionType: ActionType;
    service: Service;
}

const version = 7;

describe("getSubmissionUUID", () => {
    it("Should return the hashed value identical to manually generated value", () => {
        const segment: segment = {
            videoID: "video001" as VideoID,
            cid: "cid001",
            startTime: 13.33337,
            endTime: 42.000001,
            userID: "testuser001" as HashedUserID,
            description: "",
            category: "sponsor" as Category,
            actionType: "skip" as ActionType,
            service: Service.YouTube,
        };
        testHash(segment, version);
    });
    it("Should return identical hash for randomly generated values", () => {
        const user = genAnonUser();
        const segment: segment = {
            videoID: genRandomValue("video", "getUUID") as VideoID,
            cid: genRandomValue("cid", "getUUID"),
            startTime: Math.random() * 1000,
            endTime: Math.random() * 500,
            userID: user.pubID,
            description: genRandomValue("description", "getUUID"),
            category: "sponsor" as Category,
            actionType: "skip" as ActionType,
            service: Service.YouTube,
        };
        testHash(segment, version);
    });
    it("does not confuse cid and time boundaries when generating UUIDs", () => {
        const args = ["sponsor", ActionType.Skip, "", "same-user", 40, Service.YouTube] as const;
        const first = getSubmissionUUID(
            "video" as VideoID,
            "1",
            args[0] as Category,
            args[1],
            args[2],
            args[3] as HashedUserID,
            23,
            args[4],
            args[5],
        );
        const second = getSubmissionUUID(
            "video" as VideoID,
            "12",
            args[0] as Category,
            args[1],
            args[2],
            args[3] as HashedUserID,
            3,
            args[4],
            args[5],
        );
        assert.notStrictEqual(first, second);
    });
});
