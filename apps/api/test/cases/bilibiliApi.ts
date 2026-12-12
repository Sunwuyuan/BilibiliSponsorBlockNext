import assert from "assert";
import { BilibiliAPI } from "../../src/service/api/bilibiliApi";
import { getVideoDetails } from "../../src/service/api/getVideoDetails";
import { partialDeepEquals } from "../utils/partialDeepEquals";

const videoID = "BV1Js411o76u";
const expectedBilibili = {
    bvid: videoID,
    title: "【炮姐/AMV】我永远都会守护在你的身边！",
    pubdate: 1382776414,
    duration: 689,
    owner: {
        mid: 888465,
    },
    cid: 1176840,
};
describe("Bilibili API test", function () {
    this.timeout(15000);

    it("should be able to get Bilibili details", async () => {
        const result = await BilibiliAPI.getVideoDetailView(videoID);
        assert.ok(partialDeepEquals(result, expectedBilibili));
    });
    it("Should return a numeric view count", async () => {
        const result = await BilibiliAPI.getVideoDetailView(videoID);
        assert.ok(Number.isFinite(Number(result.stat.view)));
    });
    it("Should return data from generic endpoint", async function () {
        const videoDetail = await getVideoDetails(videoID);
        assert.ok(videoDetail);
    });
});
