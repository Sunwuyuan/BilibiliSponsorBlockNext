import assert from "assert";
import sinon from "sinon";
import { config } from "../../src/config";
import { Logger } from "../../src/utils/logger";

describe("production logger", () => {
    it("writes a structured error with context and stack", () => {
        const originalMode = config.mode;
        const originalCommit = (global as any).HEADCOMMIT;
        const consoleStub = sinon.stub(console, "log");

        config.mode = "production";
        (global as any).HEADCOMMIT = "logger-test-commit";

        try {
            Logger.error(new Error("logger test failure"), { requestID: "request-123", statusCode: 500 });
            const event = JSON.parse(consoleStub.firstCall.args[0]);

            assert.strictEqual(event.level, "ERROR");
            assert.strictEqual(event.message, "logger test failure");
            assert.strictEqual(event.version, "logger-test-commit");
            assert.strictEqual(event.requestID, "request-123");
            assert.strictEqual(event.statusCode, 500);
            assert.match(event.errorStack, /logger test failure/);
        } finally {
            config.mode = originalMode;
            (global as any).HEADCOMMIT = originalCommit;
            consoleStub.restore();
        }
    });
});
