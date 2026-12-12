import assert from "assert";
import sinon from "sinon";
import axios from "axios";
import { config } from "../../src/config";
import { resolveCategories } from "../../src/config/categoryDefinitions";
import { getYoutubeSegments } from "../../src/service/api/sponsorBlockApi";

describe("configured SponsorBlock sources", () => {
    const sandbox = sinon.createSandbox();
    afterEach(() => sandbox.restore());

    it("requests only enabled upstream categories and filters actions for each category", async () => {
        sandbox.stub(config, "categories").value(
            resolveCategories({
                categoryList: ["sponsor", "padding", "jumpscare"],
                categories: { sponsor: { actions: ["mute"] }, custom_source: { enabled: true, actions: ["mute"], sponsorBlock: true } },
            }),
        );
        const upstream = sandbox.stub(axios, "get").resolves({
            data: [
                { category: "sponsor", actionType: "mute" },
                { category: "sponsor", actionType: "skip" },
                { category: "jumpscare", actionType: "mute" },
                { category: "intro", actionType: "skip" },
                { category: "custom_source", actionType: "mute" },
            ],
        });
        assert.deepStrictEqual(await getYoutubeSegments("configured-source"), [
            { category: "sponsor", actionType: "mute" },
            { category: "custom_source", actionType: "mute" },
        ]);
        const params = upstream.firstCall.args[1].params as { categories: string; actionTypes: string };
        assert.deepStrictEqual(JSON.parse(params.categories), ["sponsor", "custom_source"]);
        assert.deepStrictEqual(JSON.parse(params.actionTypes), ["mute"]);
    });

    it("skips upstream requests when only local categories are enabled", async () => {
        sandbox.stub(config, "categories").value(resolveCategories({ categoryList: ["padding", "jumpscare"] }));
        const upstream = sandbox.stub(axios, "get");
        assert.deepStrictEqual(await getYoutubeSegments("local-only"), []);
        sinon.assert.notCalled(upstream);
    });
});
