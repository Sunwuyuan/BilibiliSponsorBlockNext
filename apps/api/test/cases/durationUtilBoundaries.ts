import assert from "assert";
import { durationEquals, durationsAllEqual } from "../../src/utils/durationUtil";

describe("duration comparison boundaries", () => {
    it("treats a difference just below the tolerance as equal", () => {
        assert.strictEqual(durationEquals(100, 101.999), true);
    });

    it("treats a difference exactly at the tolerance as different", () => {
        assert.strictEqual(durationEquals(100, 102), false);
    });

    it("uses the full range when comparing multiple durations", () => {
        assert.strictEqual(durationsAllEqual([100, 101, 101.999]), true);
        assert.strictEqual(durationsAllEqual([100, 101, 102]), false);
    });

    it("accepts empty and single-value duration collections", () => {
        assert.strictEqual(durationsAllEqual([]), true);
        assert.strictEqual(durationsAllEqual([100]), true);
    });
});
