import assert from "assert";
import { parseUserAgentFromHeaders } from "../../src/utils/userAgent";

describe("userAgent", () => {
    it("formats origin and extension version headers", () => {
        assert.strictEqual(
            "example-extension/1.2.3",
            parseUserAgentFromHeaders({
                origin: "chrome-extension://example-extension",
                "x-ext-version": "1.2.3",
            }),
        );
    });

    it("formats origin without extension version", () => {
        assert.strictEqual(
            "example-extension",
            parseUserAgentFromHeaders({
                origin: "chrome-extension://example-extension",
            }),
        );
    });

    it("returns blank without origin", () => {
        assert.strictEqual(
            "",
            parseUserAgentFromHeaders({
                "user-agent": "Mozilla/5.0",
            }),
        );
    });
});
