import { SinonStub } from "sinon";
import { getVideoDetailsMock } from "../mocks/videoDetailsMock";
import { db, privateDB } from "../../src/databases/databases";
import * as VideoDetails from "../../src/service/api/getVideoDetails";
import { invalidateSegmentCaches } from "../../src/service/segment/segmentCache";
import { getHash } from "../../src/utils/HashCacheUtil";
import { IPAddress, Service, VideoID, VideoIDHash } from "../../src/types/segments.model";
import { UserID } from "../../src/types/user.model";

export const videoID = "multipart-regression" as VideoID;

export const userID = "multipart-regression-user" as UserID;

export const ip = "127.0.0.1" as IPAddress;

export const prefix = getHash(videoID, 1).slice(0, 4) as VideoIDHash;

export const service = Service.YouTube;

export async function insert(UUID: string, cid: string | null, duration: number, time: number, owner = getHash(userID)) {
    await db.prepare(
        "run",
        `INSERT INTO "sponsorTimes"
        ("UUID", "videoID", "cid", "startTime", "endTime", "votes", "locked", "userID", "timeSubmitted", "views",
         "category", "actionType", "service", "videoDuration", "hidden", "shadowHidden", "hashedVideoID", "reputation", "description")
        VALUES(?, ?, ?, 10, 20, 0, 0, ?, ?, 0, 'sponsor', 'skip', 'YouTube', ?, 0, 0, ?, 0, '')`,
        [UUID, videoID, cid, owner, time, duration, getHash(videoID, 1)],
    );
}

export function details(durations = [100, 200]): VideoDetails.VideoDetail {
    return {
        videoId: videoID,
        authorId: "123",
        authorName: "Author",
        title: "Title",
        published: 1,
        page: durations.map((duration, index) => ({ cid: String(index + 1), duration, page: index + 1, part: `P${index + 1}` })),
    };
}

export function useMultiPartFixture() {
    let videoStub: SinonStub;
    beforeEach(async () => {
        await db.prepare("run", `DELETE FROM "sponsorTimes" WHERE "videoID" = ?`, [videoID]);
        await privateDB.prepare("run", `DELETE FROM "sponsorTimes" WHERE "videoID" = ?`, [videoID]);
        await db.prepare("run", `DELETE FROM "portVideo" WHERE "bvID" = ?`, [videoID]);
        await invalidateSegmentCaches({ videoID, service });
        videoStub = VideoDetails.getVideoDetails as SinonStub;
        videoStub.resetBehavior();
        // Unrelated legacy rows must not be touched by the refresh job in this suite.
        videoStub.resolves(null);
        videoStub.withArgs(videoID).resolves(details());
    });
    afterEach(() => {
        videoStub.resetBehavior();
        videoStub.callsFake(getVideoDetailsMock);
    });
    return { videoDetails: () => videoStub };
}
