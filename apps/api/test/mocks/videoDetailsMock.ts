import { VideoDetail } from "../../src/service/api/getVideoDetails";
import * as VideoDetailsModule from "../../src/service/api/getVideoDetails";
import { ImportMock } from "ts-mock-imports";
import { SinonStub } from "sinon";

export function getVideoDetailsMock(videoID: string): Promise<VideoDetail | null> {
    if (videoID === "knownWrongID") return Promise.resolve(null);

    const durations: Record<string, number> = {
        "duration-update": 500,
        "duration-changed": 100,
        full_video_duration_segment: 100,
        noDuration: 0,
        noDurationBoundary: 0,
        "unverified-duration-change": 0,
        "duration-change-invalid-submission": 120,
        "workflow-duration-change": 120,
        "submit-unknown-video-duration": 0,
        "vote-duration-unavailable-video": Number.NaN,
    };
    const duration = durations[videoID] ?? 4980;

    const page = [
        {
            cid: "1",
            page: 1,
            part: "P1",
            duration,
        },
    ];
    if (["multi-page-video", "concurrent-multi-page-video", "workflow-multi-page-video"].includes(videoID)) {
        page.push({
            cid: "2",
            page: 2,
            part: "P2",
            duration,
        });
    }

    return Promise.resolve({
        videoId: videoID,
        authorId: videoID === "channelid-convert" ? "ChannelID" : "ExampleChannel",
        authorName: videoID === "channelid-convert" ? "ChannelAuthor" : "Example Author",
        title: videoID === "channelid-convert" ? "Video Lookup Title" : "Example Title",
        published: 123,
        page,
    });
}

let videoDetailsStub: SinonStub | null = null;

export function installVideoDetailsMock(): void {
    if (videoDetailsStub) return;
    videoDetailsStub = ImportMock.mockFunction(VideoDetailsModule, "getVideoDetails");
    videoDetailsStub.callsFake(getVideoDetailsMock);
}
