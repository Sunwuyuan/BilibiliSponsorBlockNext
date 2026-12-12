import { syntheticCidPreview } from "../utils/cidPreview";
import assert from "assert";
import { verifyCidSegments } from "../../src/service/cid/segmentVerification";
import { evaluateSemanticSkip } from "../../src/service/cid/semanticSkip";
import { alignPreviews, frameFeature } from "../../src/service/cid/previewFeatures";
import { PreviewFingerprint } from "../../src/types/cidReplacement.model";

function preview(seed = 0): PreviewFingerprint {
    return syntheticCidPreview({ seed, duration: 240, interval: 4 });
}
const clone = (p: PreviewFingerprint) => ({ ...structuredClone(p), imageUrls: ["https://i0.hdslb.com/semantic-next.jpg"] });
const segment = { UUID: "semantic", startTime: 60, endTime: 179.99, actionType: "skip", category: "sponsor" };
const check = (a: PreviewFingerprint, b: PreviewFingerprint, s = segment) => verifyCidSegments(a, b, [s]).evidence.segmentChecks[0];
function semantic(a: PreviewFingerprint, b: PreviewFingerprint, s = segment) {
    const old = a.frames.map(frameFeature),
        next = b.frames.map(frameFeature);
    return evaluateSemanticSkip(old, next, alignPreviews(old, next), a.duration, s);
}

describe("CID semantic skip continuity", () => {
    it("accepts a two-minute sequence with 29 matching samples and one temporary replacement", () => {
        const old = preview(),
            next = clone(old);
        next.frames[30] = preview(99).frames[30];
        const evidence = semantic(old, next);
        assert.strictEqual(evidence.core.comparedFrames, 30);
        assert.strictEqual(evidence.core.informative, 29);
        assert.deepStrictEqual(evidence.reasons, []);
        assert.strictEqual(check(old, next).status, "accepted");
    });

    it("allows eight seconds of interior change for skip categories while retaining the original timestamps", () => {
        const old = preview(),
            next = clone(old),
            foreign = preview(99);
        for (const i of [29, 30]) next.frames[i] = foreign.frames[i];
        for (const category of ["sponsor", "selfpromo", "intro", "outro"]) {
            const result = check(old, next, { ...segment, category });
            assert.strictEqual(result.scope, "semantic");
            assert.strictEqual(result.status, "accepted");
            assert.strictEqual(result.startTime, segment.startTime);
            assert.strictEqual(result.endTime, segment.endTime);
        }
        assert.notStrictEqual(check(old, next, { ...segment, category: "padding" }).status, "accepted");
    });

    it("does not apply the semantic fallback to missing categories, mute, poi or full-video actions", () => {
        const old = preview(),
            next = clone(old),
            foreign = preview(99);
        for (const i of [29, 30]) next.frames[i] = foreign.frames[i];
        for (const s of [
            { ...segment, category: undefined },
            ...["mute", "poi", "full"].map((actionType) => ({ ...segment, actionType })),
        ]) {
            assert.strictEqual(check(old, next, s).semantic, undefined);
        }
    });

    it("tolerates an isolated new illustration at the boundary when surrounding content reconnects", () => {
        const old = preview(),
            next = clone(old);
        next.frames[15] = preview(99).frames[15];
        assert.strictEqual(check(old, next).scope, "semantic");
        assert.strictEqual(check(old, next).status, "accepted");
    });

    for (const boundary of [60, 180])
        it(`retains a skip when matching content moves across the ${boundary}s boundary`, () => {
            const old = preview(),
                next = clone(old);
            next.frames[boundary / 4].pixels = old.frames[boundary / 4 - 1].pixels;
            const result = check(old, next);
            assert.notStrictEqual(result.status, "accepted");
            assert.ok(result.semantic.reasons.includes("semantic_boundary_unverified"));
            assert.ok(result.semantic.boundaries.some((b) => b.crossings.length));
        });

    for (const kind of [
        "24-second replacement",
        "entire replacement",
        "reordering",
        "missing interval",
        "local offset",
        "changed resume context",
    ]) {
        it(`retains ${kind} even when the video durations are equal`, () => {
            const old = preview(),
                next = clone(old),
                foreign = preview(99);
            if (kind === "24-second replacement") for (let i = 26; i <= 31; i++) next.frames[i] = foreign.frames[i];
            if (kind === "entire replacement") for (let i = 15; i < 45; i++) next.frames[i] = foreign.frames[i];
            if (kind === "reordering") for (let i = 15; i < 45; i++) next.frames[i].pixels = old.frames[15 + ((i - 15 + 10) % 30)].pixels;
            if (kind === "missing interval") next.frames = next.frames.filter((f) => f.time < 80 || f.time > 160);
            if (kind === "local offset") for (let i = 15; i < 45; i++) next.frames[i].time += 2;
            if (kind === "changed resume context") for (let i = 45; i < 51; i++) next.frames[i] = foreign.frames[i];
            assert.notStrictEqual(check(old, next).status, "accepted");
            assert.ok(semantic(old, next).reasons.length);
        });
    }

    it("does not infer continuity from a single repeated static shot", () => {
        const old = preview();
        for (let i = 15; i < 45; i++) old.frames[i].pixels = old.frames[15].pixels;
        const next = clone(old),
            foreign = preview(99);
        for (const i of [29, 30]) next.frames[i] = foreign.frames[i];
        const result = check(old, next);
        assert.notStrictEqual(result.status, "accepted");
        assert.ok(result.semantic.reasons.includes("semantic_insufficient_distributed_anchors"));
    });

    it("requires strong matches in every third, not only in the first part", () => {
        const old = preview(),
            next = clone(old),
            foreign = preview(99);
        for (let i = 35; i < 45; i++) next.frames[i] = foreign.frames[i];
        const result = check(old, next);
        assert.notStrictEqual(result.status, "accepted");
        assert.strictEqual(result.semantic.thirds[2], 0);
    });

    it("does not count sparse sampling as a visual mismatch", () => {
        const old = preview(),
            next = clone(old);
        next.frames = next.frames.filter((f) => ![84, 100, 116, 132, 148].includes(f.time));
        const evidence = semantic(old, next);
        assert.strictEqual(evidence.core.support, 1);
        assert.deepStrictEqual(evidence.reasons, []);
    });

    it("handles video-edge intros and outros without demanding nonexistent exterior frames", () => {
        const old = preview(),
            next = clone(old),
            foreign = preview(99);
        for (const i of [29, 30]) next.frames[i] = foreign.frames[i];
        for (const s of [
            { ...segment, startTime: 0, category: "intro" },
            { ...segment, endTime: 240, category: "outro" },
        ]) {
            assert.strictEqual(check(old, next, s).scope, "semantic");
            assert.strictEqual(check(old, next, s).status, "accepted");
        }
    });

    it("cannot bypass duration, source identity or invalid-interval checks", () => {
        const old = preview(),
            next = clone(old),
            foreign = preview(99);
        for (const i of [29, 30]) next.frames[i] = foreign.frames[i];
        next.duration += 2;
        assert.notStrictEqual(check(old, next).status, "accepted");
        assert.strictEqual(check(old, next).semantic, undefined);
        next.duration = old.duration;
        next.imageUrls = old.imageUrls;
        assert.notStrictEqual(check(old, next).status, "accepted");
        assert.strictEqual(check(old, next).semantic, undefined);
        next.imageUrls = ["different"];
        for (const s of [
            { ...segment, startTime: -1 },
            { ...segment, endTime: 241 },
            { ...segment, endTime: 50 },
        ]) {
            assert.notStrictEqual(check(old, next, s).status, "accepted");
        }
    });

    it("checks overlapping skip UUIDs without inferring acceptance for an unsampled interval", () => {
        const old = preview(),
            next = clone(old),
            foreign = preview(99);
        for (const i of [29, 30]) next.frames[i] = foreign.frames[i];
        const segments = Array.from({ length: 10 }, (_, i) => ({
            ...segment,
            UUID: `overlap-${i}`,
            startTime: segment.startTime + i / 10,
        }));
        const result = verifyCidSegments(old, next, [...segments, { ...segment, UUID: "short", startTime: 117, endTime: 118 }]);
        assert.deepStrictEqual(
            result.evidence.segmentChecks.filter((s) => s.status === "accepted").map((s) => s.UUID),
            segments.map((s) => s.UUID),
        );
        assert.ok(result.evidence.segmentChecks.slice(0, 10).every((s) => s.scope === "semantic"));
        assert.notStrictEqual(result.evidence.segmentChecks[10].status, "accepted");
    });
});
