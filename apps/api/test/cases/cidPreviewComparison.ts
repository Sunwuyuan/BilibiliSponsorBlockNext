import { syntheticCidPreview } from "../utils/cidPreview";
import assert from "assert";
import { compareCidPreviews } from "../../src/service/cid/previewComparison";
import { PreviewFingerprint } from "../../src/types/cidReplacement.model";

function preview(seed = 0): PreviewFingerprint {
    return syntheticCidPreview({ seed });
}
function copy(p: PreviewFingerprint): PreviewFingerprint {
    return { ...structuredClone(p), imageUrls: ["https://i0.hdslb.com/replacement.jpg"] };
}

describe("CID preview boundary and sequence checks", () => {
    it("allows an isolated interior edit while requiring both skip boundaries", () => {
        const old = preview(),
            next = copy(old);
        next.frames[30].pixels = preview(99).frames[30].pixels;
        const result = compareCidPreviews(old, next, [{ startTime: 50, endTime: 500 }]);
        assert.strictEqual(result.status, "accepted");
        assert.ok(result.evidence.regions[0].matchRatio < 1);
    });

    it("blocks consecutive inserted content even with a high overall match ratio", () => {
        const old = preview(),
            next = copy(old),
            foreign = preview(99);
        for (const i of [30, 31]) next.frames[i].pixels = foreign.frames[i].pixels;
        const result = compareCidPreviews(old, next, [{ startTime: 50, endTime: 500 }]);
        assert.ok(result.evidence.matchRatio > 0.95);
        assert.strictEqual(result.reason, "segment_region_changed");
    });

    it("blocks a changed start or end despite unchanged interior content", () => {
        for (const i of [9, 10, 99, 100]) {
            const old = preview(),
                next = copy(old);
            next.frames[i].pixels = preview(99).frames[i].pixels;
            assert.notStrictEqual(compareCidPreviews(old, next, [{ startTime: 50, endTime: 499 }]).status, "accepted");
        }
    });

    it("does not accept a persistent two-second displacement as a sampling mismatch", () => {
        const old = preview(),
            next = copy(old);
        next.frames.forEach((f) => (f.time += 2));
        assert.strictEqual(compareCidPreviews(old, next).reason, "timeline_offset");
    });

    it("blocks a displaced local interval even if the global offset is zero", () => {
        const old = preview(),
            next = copy(old);
        for (let i = 40; i < 50; i++) next.frames[i].time += 2;
        const result = compareCidPreviews(old, next);
        assert.strictEqual(result.evidence.medianOffset, 0);
        assert.strictEqual(result.reason, "timeline_offset");
    });

    it("never reuses or reverses a paired frame", () => {
        const old = preview(),
            next = copy(old);
        next.frames = next.frames.filter((_, i) => i % 11 !== 5);
        next.frames.forEach((f, i) => (f.time += i % 2));
        const { pairs } = compareCidPreviews(old, next).evidence;
        assert.ok(pairs.length > 50);
        assert.strictEqual(new Set(pairs.map((p) => p.oldTime)).size, pairs.length);
        assert.strictEqual(new Set(pairs.map((p) => p.newTime)).size, pairs.length);
        assert.ok(pairs.every((p, i) => !i || (p.oldTime > pairs[i - 1].oldTime && p.newTime > pairs[i - 1].newTime)));
    });

    it("cannot use matching colours alone to verify different content", () => {
        const old = preview(),
            next = copy(old);
        next.frames.forEach((f) => {
            const original = Buffer.from(f.pixels, "base64"),
                shuffled = Buffer.alloc(432);
            for (let i = 0; i < 144; i++) original.copy(shuffled, i * 3, (143 - i) * 3, (144 - i) * 3);
            f.pixels = shuffled.toString("base64");
        });
        assert.strictEqual(compareCidPreviews(old, next).status, "rejected");
    });

    it("does not weaken duration equality", () => {
        const old = preview(),
            next = copy(old);
        next.duration++;
        assert.strictEqual(compareCidPreviews(old, next).reason, "duration_mismatch");
    });
});
