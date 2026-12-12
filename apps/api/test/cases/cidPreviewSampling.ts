import { syntheticCidPreview } from "../utils/cidPreview";
import assert from "assert";
import { compareCidPreviews } from "../../src/service/cid/previewComparison";
import { verifyCidSegments } from "../../src/service/cid/segmentVerification";
import { PreviewFingerprint } from "../../src/types/cidReplacement.model";

function preview(seed = 0): PreviewFingerprint {
    return syntheticCidPreview({ seed });
}
const clone = (p: PreviewFingerprint) => ({ ...structuredClone(p), imageUrls: ["https://i0.hdslb.com/next.jpg"] });
const segment = { UUID: "skip", startTime: 200, endTime: 300, actionType: "skip" };
const boundaries = new Set([195, 200, 295, 300]);
const blank = (value = 0) => Buffer.alloc(432, value).toString("base64");

describe("CID missing sampling evidence", () => {
    it("accepts unequal sampling in either direction without treating absent frames as different images", () => {
        const dense = preview(),
            sparse = clone(dense);
        sparse.frames = sparse.frames.filter((f, i) => boundaries.has(f.time) || i % 3 !== 1);
        assert.ok(sparse.frames.length / dense.frames.length < 0.85);
        for (const [old, next] of [
            [dense, sparse],
            [sparse, dense],
        ]) {
            const result = verifyCidSegments(old, next, [segment]);
            assert.strictEqual(result.status, "accepted");
            assert.strictEqual(result.evidence.matchRatio, 1);
            assert.strictEqual(result.evidence.regions[0].matchRatio, 1);
            assert.deepStrictEqual(result.evidence.mismatchTimes, []);
            assert.deepStrictEqual(result.evidence.excludedRanges, []);
            assert.ok(result.evidence.uncomparedRanges.length > 0);
        }
    });

    it("also excludes sampling gaps from local context ratios", () => {
        const old = preview(),
            next = clone(old),
            foreign = preview(7);
        next.frames.forEach((f, i) => {
            if (f.time < 120 || f.time > 380) f.pixels = foreign.frames[i].pixels;
        });
        next.frames = next.frames.filter((f, i) => boundaries.has(f.time) || i % 3 !== 1);
        const result = verifyCidSegments(old, next, [segment]);
        assert.strictEqual(result.status, "accepted");
        assert.strictEqual(result.evidence.segmentChecks[0].scope, "local30");
        const window = result.evidence.segmentChecks[0].localAttempts[0].window;
        assert.strictEqual(window.matchRatio, 1);
        assert.strictEqual(window.longestMissing, 0);
        assert.ok(window.unpairedOldFrames > 0);
    });

    it("does not skip a same-time mismatch to choose a similar neighbour", () => {
        const old = preview(),
            next = clone(old);
        next.frames[40].pixels = preview(7).frames[40].pixels;
        next.frames.splice(41, 0, { ...old.frames[40], time: 202 });
        const result = verifyCidSegments(old, next, [segment]);
        const pair = result.evidence.pairs.find((p) => p.oldTime === 200);
        assert.strictEqual(pair.newTime, 200);
        assert.strictEqual(pair.kind, "different");
        assert.ok(result.evidence.mismatchTimes.includes(200));
        assert.notStrictEqual(result.status, "accepted");
    });

    it("retains different paired frames in the denominator even with unequal sample counts", () => {
        const old = preview(),
            next = clone(old),
            foreign = preview(7);
        next.frames[49].pixels = foreign.frames[49].pixels;
        next.frames[50].pixels = foreign.frames[50].pixels;
        next.frames = next.frames.filter((f) => ![225, 265, 285].includes(f.time));
        const result = verifyCidSegments(old, next, [segment]);
        assert.notStrictEqual(result.status, "accepted");
        assert.ok(result.evidence.matchRatio < 1);
        assert.ok(result.evidence.mismatchTimes.includes(245));
        assert.ok(result.evidence.mismatchTimes.includes(250));
        assert.ok(!result.evidence.mismatchTimes.includes(225));
    });

    it("keeps an unpaired boundary change unverified instead of deleting its timestamp", () => {
        const old = preview(),
            next = clone(old);
        next.frames[40] = { ...preview(7).frames[40], time: 204 };
        const result = verifyCidSegments(old, next, [segment]);
        assert.strictEqual(result.reason, "segment_boundary_unverified");
        assert.ok(result.evidence.unpairedOldTimes.includes(200));
        assert.ok(result.evidence.unpairedNewTimes.includes(204));
        assert.ok(!result.evidence.mismatchTimes.includes(200));
    });

    it("reports a long interval without comparable samples as insufficient evidence", () => {
        const old = preview(),
            next = clone(old);
        next.frames = next.frames.filter((f) => f.time <= 210 || f.time >= 290);
        const result = verifyCidSegments(old, next, [segment]);
        assert.notStrictEqual(result.status, "accepted");
        assert.strictEqual(result.reason, "insufficient_segment_coverage");
        assert.strictEqual(result.evidence.matchRatio, 1);
        assert.deepStrictEqual(result.evidence.mismatchTimes, []);
    });

    it("handles zero comparable samples without inventing a visual mismatch or NaN ratio", () => {
        const old = preview(),
            next = clone(old);
        old.frames = old.frames.filter((f) => f.time < 250);
        next.frames = next.frames.filter((f) => f.time > 350);
        const result = compareCidPreviews(old, next);
        assert.strictEqual(result.status, "inconclusive");
        assert.strictEqual(result.reason, "insufficient_aligned_evidence");
        assert.strictEqual(result.evidence.comparedFrames, 0);
        assert.strictEqual(result.evidence.matchRatio, 0);
        assert.deepStrictEqual(result.evidence.mismatchTimes, []);
    });

    it("verifies overlapping intervals with flat boundaries independently", () => {
        const old = preview();
        old.frames[39].pixels = blank();
        old.frames[60].pixels = blank();
        const segments = [0, 0.2, 1.1, 2, 3].map((offset, i) => ({
            ...segment,
            UUID: `overlap-${i}`,
            startTime: segment.startTime + offset,
        }));
        const result = verifyCidSegments(old, clone(old), segments);
        assert.deepStrictEqual(
            result.evidence.segmentChecks.filter((s) => s.status === "accepted").map((s) => s.UUID),
            segments.map((s) => s.UUID),
        );
    });

    it("accepts matching flat boundary frames anchored by informative content on both sides", () => {
        const old = preview();
        old.frames[39].pixels = blank();
        old.frames[60].pixels = blank();
        const next = clone(old);
        assert.strictEqual(verifyCidSegments(old, next, [segment]).status, "accepted");
    });

    it("does not use a different blank, displaced blank, or long flat run as a boundary proof", () => {
        for (const kind of ["different", "displaced", "flat-run"]) {
            const old = preview();
            old.frames[39].pixels = blank();
            if (kind === "flat-run") for (let i = 35; i <= 42; i++) old.frames[i].pixels = blank();
            const next = clone(old);
            if (kind === "different") next.frames[39].pixels = blank(100);
            if (kind === "displaced") next.frames[39].time += 2;
            assert.notStrictEqual(verifyCidSegments(old, next, [segment]).status, "accepted");
        }
    });
});
