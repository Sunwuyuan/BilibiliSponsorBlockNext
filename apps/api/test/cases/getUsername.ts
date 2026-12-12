import { getHash } from "../../src/utils/HashCacheUtil";
import { client } from "../utils/httpClient";
import assert from "assert";
import sinon from "sinon";
import { UsernameModerationApi } from "../../src/service/api/UsernameModerationApi";

// helpers
const getUsername = (userID: string) =>
    client({
        url: "/api/getUsername",
        params: { userID },
    });

const postSetUserName = (userID: string, username: string) =>
    client({
        method: "POST",
        url: "/api/setUsername",
        params: {
            userID,
            username,
        },
    });

const userOnePrivate = "getUsername_0";
const userOnePublic = getHash(userOnePrivate);
const userOneUsername = "getUsername_username";

describe("getUsername test", function () {
    let moderationStub: sinon.SinonStub;

    before(() => {
        moderationStub = sinon.stub(UsernameModerationApi, "checkNickname").resolves(true);
    });

    after(() => moderationStub.restore());

    it("Should get back publicUserID if not set", (done) => {
        getUsername(userOnePrivate)
            .then((result) => {
                assert.strictEqual(result.data.userName, userOnePublic);
                done();
            })
            .catch((err) => done(err));
    });
    it("Should be able to get username after setting", (done) => {
        postSetUserName(userOnePrivate, userOneUsername)
            .then(async (response) => {
                assert.strictEqual(response.status, 200);
                const result = await getUsername(userOnePrivate);
                const actual = result.data.userName;
                assert.strictEqual(actual, userOneUsername);
                done();
            })
            .catch((err) => done(err));
    });
    it("Should return 400 if no userID provided", (done) => {
        client({
            url: "/api/getUsername",
        })
            .then((res) => {
                assert.strictEqual(res.status, 400);
                done();
            })
            .catch((err) => done(err));
    });
});
