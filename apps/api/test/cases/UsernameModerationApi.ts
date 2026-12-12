import assert from "assert";
import axios from "axios";
import sinon from "sinon";
import { Readable } from "stream";
import { config } from "../../src/config";
import { UsernameModerationApi } from "../../src/service/api/UsernameModerationApi";

describe("UsernameModerationApi", () => {
    const sandbox = sinon.createSandbox();
    afterEach(() => sandbox.restore());

    it("Should keep stream mode and parse true from OpenAI-compatible SSE", async () => {
        sandbox.stub(config, "usernameModerationApiURL").value("https://moderation.example.invalid/v1/chat/completions");
        sandbox.stub(config, "usernameModerationApiModel").value("glm-5");
        sandbox.stub(config, "usernameModerationApiKey").value("");

        const postStub = sandbox.stub(axios, "post").resolves({
            data: Readable.from([
                "data: {\"choices\":[{\"delta\":{\"role\":\"assistant\"}}]}\n",
                "\n",
                "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"分析中\"}}]}\n",
                "\n",
                "data: {\"choices\":[{\"delta\":{\"content\":\"tr\"}}]}\n",
                "\n",
                "data: {\"choices\":[{\"delta\":{\"content\":\"ue\"}}]}\n",
                "\n",
                "data: [DONE]\n",
                "\n",
            ]),
        } as never);

        const result = await UsernameModerationApi.checkNickname("normal_user");
        const requestBody = postStub.firstCall.args[1] as { model: string; reasoning_effort: string; stream: boolean };
        const requestOptions = postStub.firstCall.args[2] as { responseType: string; timeout: number };

        assert.strictEqual(result, true);
        assert.strictEqual(postStub.callCount, 1);
        assert.strictEqual(postStub.firstCall.args[0], "https://moderation.example.invalid/v1/chat/completions");
        assert.strictEqual(requestBody.model, "glm-5");
        assert.strictEqual(requestBody.reasoning_effort, "low");
        assert.strictEqual(requestBody.stream, true);
        assert.strictEqual(requestOptions.responseType, "stream");
        assert.strictEqual(requestOptions.timeout, 5000);
    });

    it("Should parse false from OpenAI-compatible SSE", async () => {
        sandbox.stub(config, "usernameModerationApiURL").value("https://moderation.example.invalid/v1/chat/completions");
        sandbox.stub(config, "usernameModerationApiModel").value("glm-5");
        sandbox.stub(config, "usernameModerationApiKey").value("");

        sandbox.stub(axios, "post").resolves({
            data: Readable.from([
                "data: {\"choices\":[{\"delta\":{\"content\":\"fa\"}}]}\n",
                "\n",
                "data: {\"choices\":[{\"delta\":{\"content\":\"lse\"}}]}\n",
                "\n",
                "data: [DONE]\n",
                "\n",
            ]),
        } as never);

        const result = await UsernameModerationApi.checkNickname("bad_user");

        assert.strictEqual(result, false);
    });

    it("Should retry once after a failed request", async () => {
        sandbox.stub(config, "usernameModerationApiURL").value("https://moderation.example.invalid/v1/chat/completions");
        sandbox.stub(config, "usernameModerationApiModel").value("glm-5");
        sandbox.stub(config, "usernameModerationApiKey").value("");

        const postStub = sandbox.stub(axios, "post");
        postStub.onFirstCall().rejects(new Error("temporary failure"));
        postStub.onSecondCall().resolves({
            data: Readable.from([
                "data: {\"choices\":[{\"delta\":{\"content\":\"true\"}}]}\n",
                "data: [DONE]\n",
            ]),
        } as never);

        const result = await UsernameModerationApi.checkNickname("normal_user");

        assert.strictEqual(result, true);
        assert.strictEqual(postStub.callCount, 2);
    });

    it("Should stop after two failed requests", async () => {
        sandbox.stub(config, "usernameModerationApiURL").value("https://moderation.example.invalid/v1/chat/completions");
        sandbox.stub(config, "usernameModerationApiModel").value("glm-5");
        sandbox.stub(config, "usernameModerationApiKey").value("");

        const postStub = sandbox.stub(axios, "post").rejects(new Error("temporary failure"));
        await assert.rejects(UsernameModerationApi.checkNickname("normal_user"), /temporary failure/);
        assert.strictEqual(postStub.callCount, 2);
    });

    if (process.env.TEST_USERNAME_MODERATION_INTEGRATION) {
        it("Should reach the configured OpenAI-compatible moderation service", async function () {
            this.timeout(60000);
            const result = await UsernameModerationApi.checkNickname("normal_test_user");
            assert.strictEqual(result, true);
        });
    }
});
