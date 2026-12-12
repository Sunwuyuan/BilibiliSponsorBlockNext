import assert from "assert";
import sinon from "sinon";
import { db } from "../../src/databases/databases";
import * as Locks from "../../src/service/redis/redisLock";
import { SubmissionInput } from "../../src/service/segment/submitSegmentInput";
import { getHash } from "../../src/utils/HashCacheUtil";
import { getMatchVideoUUID, getPortSegmentUUID } from "../../src/utils/getSubmissionUUID";
import * as PortVideoRepository from "../../src/dao/portVideo";
import { PortVideo } from "../../src/types/portVideo.model";
import { hidePortVideoByUUID } from "../../src/dao/portVideo";
import * as SponsorBlock from "../../src/service/api/sponsorBlockApi";
import * as YouTube from "../../src/service/api/youtubeApi";
import { client } from "../utils/httpClient";
import { videoID, userID, insert, useMultiPartFixture } from "../utils/multiPartSegments";

describe("multiPartPortVideo", () => {
    useMultiPartFixture();

    it("hides the port binding rather than an unrelated segment with the same UUID", async () => {
        await insert("multipart-port", "1", 100, 1);
        await db.prepare(
            "run",
            `INSERT INTO "portVideo" ("UUID", "bvID", "cid", "ytbID", "userID", "timeSubmitted", "biliDuration", "ytbDuration", "hidden", "votes", "locked", "hashedBvID") VALUES('multipart-port', ?, '1', 'ytb', 'user', 1, 100, 100, 0, 0, 0, ?)`,
            [videoID, getHash(videoID, 1)],
        );
        await hidePortVideoByUUID("multipart-port", videoID);
        const port = await db.prepare("get", `SELECT "hidden" FROM "portVideo" WHERE "UUID" = 'multipart-port'`);
        const segment = await db.prepare("get", `SELECT "hidden" FROM "sponsorTimes" WHERE "UUID" = 'multipart-port'`);
        assert.strictEqual(port.hidden, 2);
        assert.strictEqual(segment.hidden, 0);
    });

    it("generates distinct port UUIDs for simultaneous bindings on different pages", () => {
        const duration = 100 as SubmissionInput["videoDuration"];
        assert.notStrictEqual(
            getMatchVideoUUID(videoID, videoID, getHash(userID), duration, duration, 1, "1"),
            getMatchVideoUUID(videoID, videoID, getHash(userID), duration, duration, 1, "2"),
        );
        assert.notStrictEqual(
            getPortSegmentUUID(videoID, videoID, "ytb-segment", 1, "1"),
            getPortSegmentUUID(videoID, videoID, "ytb-segment", 1, "2"),
        );
    });

    it("releases the port submission lock on missing or wrong cid", async () => {
        const youtube = sinon.stub(SponsorBlock, "getYoutubeSegments").resolves([]);
        const duration = sinon.stub(YouTube.YouTubeAPI, "getYoutubeVideoDuration").resolves(100 as SubmissionInput["videoDuration"]);
        const unlock = sinon.spy();
        const lock = sinon.stub(Locks, "acquireLock").resolves({ status: true, unlock });
        try {
            const body = { bvID: videoID, ytbID: "test-video", userID, biliDuration: 100 };
            assert.strictEqual((await client.post("/api/portVideo", body)).status, 400);
            sinon.assert.calledOnce(unlock);
            assert.strictEqual((await client.post("/api/portVideo", { ...body, cid: "9" })).status, 400);
            sinon.assert.calledTwice(unlock);
        } finally {
            youtube.restore();
            duration.restore();
            lock.restore();
        }
    });

    it("looks up the port binding for the requested cid", async () => {
        const bindings = sinon.stub(PortVideoRepository, "getPortVideoByBvIDCached").resolves([
            { bvID: "BV1xx411c7mD", cid: "1", UUID: "first-binding" },
            { bvID: "BV1xx411c7mD", cid: "2", UUID: "second-binding" },
        ] as PortVideo[]);
        try {
            const response = await client.get("/api/portVideo", { params: { videoID: "BV1xx411c7mD", cid: "2" } });
            assert.strictEqual(response.status, 200);
            assert.strictEqual(response.data.UUID, "second-binding");
            assert.strictEqual((await client.get("/api/portVideo", { params: { videoID: "BV1xx411c7mD", cid: "3" } })).status, 404);
        } finally {
            bindings.restore();
        }
    });
});
