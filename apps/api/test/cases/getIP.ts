import assert from "assert";
import sinon from "sinon";
import { config } from "../../src/config";
import { getIP } from "../../src/utils/getIP";
import { createRequest } from "../mocks/mockExpressRequest";

describe("getIP", () => {
    let modeStub: sinon.SinonStub;

    beforeEach(() => (modeStub = sinon.stub(config, "mode").value("production")));
    afterEach(() => modeStub.restore());

    it("reads the normalized X-Forwarded-For header", () => {
        const req = createRequest({
            headers: { "x-forwarded-for": "127.0.1.1" },
            socket: { remoteAddress: "127.0.1.4" },
        });

        assert.strictEqual(getIP(req), "127.0.1.1");
    });

    it("uses the first IP if an upstream sends a list", () => {
        const req = createRequest({
            headers: { "x-forwarded-for": " 2001:db8::1, 127.0.1.2 " },
            socket: { remoteAddress: "127.0.1.4" },
        });

        assert.strictEqual(getIP(req), "2001:db8::1");
    });

    it("falls back to the socket when the normalized header is missing", () => {
        const req = createRequest({
            headers: {
                "cf-connecting-ip": "127.0.1.2",
                "x-real-ip": "127.0.1.3",
            },
            socket: { remoteAddress: "127.0.1.4" },
        });

        assert.strictEqual(getIP(req), "127.0.1.4");
    });

    it("returns a stable rate-limit key if no address is available", () => {
        const req = createRequest({ headers: {}, socket: {} });

        assert.strictEqual(getIP(req), "0.0.0.0");
    });

    it("keeps the isolated test address in test mode", () => {
        modeStub.restore();
        modeStub = sinon.stub(config, "mode").value("test");
        const req = createRequest({
            headers: { "x-forwarded-for": "127.0.1.1" },
            socket: { remoteAddress: "127.0.1.4" },
        });

        assert.strictEqual(getIP(req), "127.0.0.1");
    });
});
