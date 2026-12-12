import { IDatabase } from "../../src/databases/IDatabase";
import { Service, VideoIDHash } from "../../src/types/segments.model";
import { HashedUserID } from "../../src/types/user.model";
import { genRandom, genRandomValue } from "./getRandom";
import { getHash } from "../../src/utils/HashCacheUtil";

interface baseParams {
    videoID?: string;
    hashedVideoID?: VideoIDHash | "";
    userID?: HashedUserID | "";
    service?: Service;
    timeSubmitted?: number;
    UUID?: string;
}

// sponsorTimes
interface insertSegmentParams extends baseParams {
    startTime?: number;
    endTime?: number;
    votes?: number;
    locked?: boolean | number;
    views?: number;
    category?: string;
    actionType?: string;
    videoDuration?: number;
    hidden?: boolean | number;
    shadowHidden?: boolean | number;
    description?: string;
}
const defaultSegmentParams: insertSegmentParams = {
    videoID: "",
    startTime: 0,
    endTime: 0,
    votes: 0,
    locked: false,
    UUID: "",
    userID: "",
    timeSubmitted: 0,
    views: 0,
    category: "sponsor",
    actionType: "skip",
    service: Service.YouTube,
    videoDuration: 0,
    hidden: false,
    shadowHidden: false,
    hashedVideoID: "",
    description: "",
};

const generateDefaults = (identifier: string) => ({
    videoID: `vid-${identifier}`,
    hashedVideoID: getHash(`vid-${identifier}`),
    userID: `user-${identifier}`,
    UUID: genRandomValue("uuid", identifier, 2),
});

export const insertSegment = async (db: IDatabase, overrides: insertSegmentParams = {}, identifier?: string) => {
    const query =
        'INSERT INTO "sponsorTimes" ("videoID", "startTime", "endTime", "votes", "locked", "UUID", "userID", "timeSubmitted", "views", "category", "actionType", "service", "videoDuration", "hidden", "shadowHidden", "hashedVideoID", "description") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
    // generate defaults
    identifier = identifier ?? genRandom();
    const defaults = generateDefaults(identifier);
    const params = { ...defaultSegmentParams, ...defaults, ...overrides };
    // convert bool to 0 | 1
    params.locked = Number(params.locked);
    params.hidden = Number(params.hidden);
    params.shadowHidden = Number(params.shadowHidden);
    await db.prepare("run", query, Object.values(params));
};
