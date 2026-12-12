import assert from "assert";
import { config } from "../../src/config";

describe("environment", () => {
    it("minUserIDLength should be < 10", () => {
        assert(config.minUserIDLength < 10);
    });
    it("nodeJS major version should be >= 22", () => {
        const [major] = process.versions.node.split(".").map((i) => parseInt(i));
        assert(major >= 22);
    });
    it("Redis should default to database zero", () => {
        assert.strictEqual(config.redis.database, 0);
    });
});
