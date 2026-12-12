import assert from "assert";
import axios from "axios";
import sinon from "sinon";
import { config } from "../../src/config";
import { YouTubeAPI } from "../../src/service/api/youtubeApi";

describe("YouTube duration lookup", () => {
    const id = "jNQXAC9IVRw";
    const url = `https://www.youtube.com/watch?v=${id}`;
    const metadata = (canonical: string) =>
        `<head><link rel="canonical" href="${canonical}"><meta itemprop="duration" content="PT19S"></head>`;
    const originalKey = config.youtubeDataApiKey;
    afterEach(() => {
        sinon.restore();
        config.youtubeDataApiKey = originalKey;
    });

    it("uses the requested video's public metadata after a Data API failure", async () => {
        config.youtubeDataApiKey = "test-key";
        const get = sinon.stub(axios, "get");
        get.onFirstCall().rejects(new Error("quota exceeded"));
        get.onSecondCall().resolves({ data: metadata(url) });
        assert.strictEqual(await YouTubeAPI.getYoutubeVideoDuration(id), 19);
        assert.strictEqual(get.secondCall.args[0], url);
    });

    it("rejects metadata from a different page when no API key is configured", async () => {
        config.youtubeDataApiKey = "";
        const get = sinon.stub(axios, "get").resolves({ data: metadata(url + "x") });
        assert.strictEqual(await YouTubeAPI.getYoutubeVideoDuration(id), null);
        sinon.assert.calledOnce(get);
    });
});
