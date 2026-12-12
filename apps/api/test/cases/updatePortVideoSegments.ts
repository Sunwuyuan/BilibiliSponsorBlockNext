import assert from "assert";
import sinon, { SinonStub } from "sinon";
import { ImportMock } from "ts-mock-imports";
import * as PortVideoRepository from "../../src/dao/portVideo";
import * as SkipSegmentRepository from "../../src/dao/skipSegment";
import { updateSegmentsFromSB } from "../../src/routes/getPortVideo";
import * as SponsorBlockApi from "../../src/service/api/sponsorBlockApi";
import * as SegmentCache from "../../src/service/segment/segmentCache";
import { PortVideoDB } from "../../src/types/portVideo.model";
import { ActionType, DBSegment, Segment, VideoDuration, VideoID } from "../../src/types/segments.model";

describe("updateSegmentsFromSB cache invalidation", () => {
    const duration = 4980 as VideoDuration;
    const bvID = "port-cache-failure" as VideoID;
    const portVideo = {
        bvID,
        cid: "1",
        ytbID: "youtube-port-cache-failure",
        UUID: "port-cache-record",
        biliDuration: duration,
        ytbDuration: duration,
        userAgent: "test",
    } as PortVideoDB;
    const storedSegment = {
        videoID: bvID,
        cid: "1",
        UUID: "stored-port-segment",
        ytbSegmentUUID: "youtube-existing-segment",
        portUUID: portVideo.UUID,
        votes: 1,
    } as DBSegment;

    let stubs: SinonStub[];
    let getSegmentsStub: SinonStub;
    let youtubeSegmentsStub: SinonStub;
    let hideSegmentsStub: SinonStub;
    let saveSegmentsStub: SinonStub;
    let updateVotesStub: SinonStub;
    let hidePortVideoStub: SinonStub;
    let invalidateCachesStub: SinonStub;

    const youtubeSegment = (UUID: string, videoDuration = duration): Segment =>
        ({
            cid: "1",
            category: "sponsor",
            actionType: ActionType.Skip,
            segment: [0, 10],
            UUID,
            videoDuration,
            locked: false,
            votes: 2,
            description: "",
        }) as Segment;

    beforeEach(() => {
        youtubeSegmentsStub = ImportMock.mockFunction(SponsorBlockApi, "getYoutubeSegments");
        getSegmentsStub = ImportMock.mockFunction(SegmentCache, "getSegmentsByVideoID");
        hideSegmentsStub = ImportMock.mockFunction(SkipSegmentRepository, "hideSegmentsByUUID");
        saveSegmentsStub = ImportMock.mockFunction(SkipSegmentRepository, "saveNewSegments");
        updateVotesStub = ImportMock.mockFunction(SkipSegmentRepository, "updateVotes");
        hidePortVideoStub = ImportMock.mockFunction(PortVideoRepository, "hidePortVideoByUUID");
        invalidateCachesStub = ImportMock.mockFunction(SegmentCache, "invalidateSegmentCachesByVideoID");
        stubs = [
            youtubeSegmentsStub,
            getSegmentsStub,
            hideSegmentsStub,
            saveSegmentsStub,
            updateVotesStub,
            hidePortVideoStub,
            invalidateCachesStub,
        ];

        youtubeSegmentsStub.resolves([youtubeSegment(storedSegment.ytbSegmentUUID), youtubeSegment("youtube-new-segment")]);
        getSegmentsStub.resolves([storedSegment]);
        hideSegmentsStub.resolves();
        saveSegmentsStub.resolves();
        updateVotesStub.resolves();
        hidePortVideoStub.resolves();
        invalidateCachesStub.resolves();
    });

    afterEach(() => {
        stubs.reverse().forEach((stub) => stub.restore());
    });

    it("invalidates caches when inserting new segments fails after hiding", async () => {
        saveSegmentsStub.rejects(new Error("segment persistence failed"));

        await assert.rejects(updateSegmentsFromSB(portVideo), /segment persistence failed/);

        sinon.assert.calledOnce(hideSegmentsStub);
        sinon.assert.calledOnce(saveSegmentsStub);
        sinon.assert.notCalled(updateVotesStub);
        sinon.assert.calledOnceWithExactly(invalidateCachesStub, bvID);
    });

    it("invalidates caches when updating votes fails after inserting", async () => {
        updateVotesStub.rejects(new Error("vote update failed"));

        await assert.rejects(updateSegmentsFromSB(portVideo), /vote update failed/);

        sinon.assert.calledOnce(hideSegmentsStub);
        sinon.assert.calledOnce(saveSegmentsStub);
        sinon.assert.calledOnce(updateVotesStub);
        sinon.assert.calledOnceWithExactly(invalidateCachesStub, bvID);
    });

    it("invalidates segment caches when hiding the port video fails", async () => {
        youtubeSegmentsStub.resolves([youtubeSegment(storedSegment.ytbSegmentUUID, 4900 as VideoDuration)]);
        hidePortVideoStub.rejects(new Error("port video update failed"));

        await assert.rejects(updateSegmentsFromSB(portVideo), /port video update failed/);

        sinon.assert.calledOnce(hideSegmentsStub);
        sinon.assert.calledOnce(hidePortVideoStub);
        sinon.assert.notCalled(saveSegmentsStub);
        sinon.assert.notCalled(updateVotesStub);
        sinon.assert.calledOnceWithExactly(invalidateCachesStub, bvID);
    });
    it("does not hide another page when the bound page duration changes", async () => {
        getSegmentsStub.resolves([storedSegment, { ...storedSegment, UUID: "other-page", cid: "2" }]);
        await updateSegmentsFromSB({ ...portVideo, biliDuration: 4900 as VideoDuration });
        sinon.assert.calledOnceWithExactly(hideSegmentsStub, [storedSegment.UUID]);
        sinon.assert.notCalled(saveSegmentsStub);
    });

    it("uses the stored YouTube duration when checking binding validity", async () => {
        await updateSegmentsFromSB({ ...portVideo, ytbDuration: 4900 as VideoDuration });
        sinon.assert.calledOnceWithExactly(hidePortVideoStub, portVideo.UUID, bvID);
        sinon.assert.notCalled(saveSegmentsStub);
    });
});
