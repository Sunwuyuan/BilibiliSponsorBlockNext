import { syntheticCidPreview } from "../utils/cidPreview";
import assert from "assert";
import { verifyCidSegments } from "../../src/service/cid/segmentVerification";
import { PreviewFingerprint } from "../../src/types/cidReplacement.model";

function preview(seed = 0): PreviewFingerprint {
    return syntheticCidPreview({ seed });
}
const segment = { UUID: "one", startTime: 200, endTime: 300, actionType: "skip" };
const clone = (p: PreviewFingerprint) => ({ ...structuredClone(p), imageUrls: ["https://i0.hdslb.com/new.jpg"] });
const modifyFar = (next: PreviewFingerprint) =>
    next.frames.forEach((f, i) => {
        if (f.time < 120 || f.time > 380) f.pixels = preview(7).frames[i].pixels;
    });

describe("CID per-segment local verification", () => {
    it("accepts stable skip content and context despite a distant replacement", () => {
        const old = preview(),
            next = clone(old);
        modifyFar(next);
        const result = verifyCidSegments(old, next, [segment]);
        assert.strictEqual(result.evidence.globalStatus, "rejected");
        assert.strictEqual(result.status, "accepted");
        assert.strictEqual(result.evidence.segmentChecks[0].scope, "local30");
    });

    it("does not infer equivalence for an unverified interval or a whole-video label", () => {
        const old = preview(),
            next = clone(old);
        modifyFar(next);
        const result = verifyCidSegments(old, next, [
            segment,
            { ...segment, UUID: "far", startTime: 400, endTime: 450 },
            { ...segment, UUID: "full", startTime: 0, endTime: 0, actionType: "full" },
        ]);
        assert.deepStrictEqual(
            result.evidence.segmentChecks.filter((s) => s.status === "accepted").map((s) => s.UUID),
            ["one"],
        );
    });

    it("keeps boundary edits and consecutive inserted content blocked after a global failure", () => {
        for (const changed of [[39], [40], [59], [60], [49, 50]]) {
            const old = preview(),
                next = clone(old),
                different = preview(7);
            modifyFar(next);
            for (const i of changed) next.frames[i].pixels = different.frames[i].pixels;
            const result = verifyCidSegments(old, next, [segment]);
            assert.notStrictEqual(result.status, "accepted");
            assert.strictEqual(result.evidence.segmentChecks[0].localAttempts.length, 1);
        }
    });

    it("does not dilute an observed near-context mismatch by expanding the window", () => {
        const old = preview(),
            next = clone(old),
            different = preview(7);
        modifyFar(next);
        for (const i of [36, 37, 38]) next.frames[i].pixels = different.frames[i].pixels;
        const result = verifyCidSegments(old, next, [segment]);
        const check = result.evidence.segmentChecks[0];
        assert.strictEqual(check.reason, "one_side_context_mismatch");
        assert.strictEqual(check.localAttempts.length, 1);
    });

    it("expands to 60 seconds only when the 30-second proof lacks coverage", () => {
        const old = syntheticCidPreview({ interval: 9 }),
            next = clone(old);
        const different = syntheticCidPreview({ interval: 9, seed: 7 });
        next.frames.forEach((f, i) => {
            if (f.time < 520) f.pixels = different.frames[i].pixels;
        });
        const result = verifyCidSegments(old, next, [{ UUID: "outro", startTime: 587, endTime: 599, actionType: "skip" }]);
        const check = result.evidence.segmentChecks[0];
        assert.strictEqual(check.status, "accepted");
        assert.strictEqual(check.scope, "local60");
        assert.strictEqual(check.localAttempts[0].reason, "insufficient_local_evidence");
        assert.strictEqual(check.localAttempts[1].reason, null);
    });

    it("does not turn persistent timeline displacement into a local pass", () => {
        const old = preview(),
            next = clone(old);
        next.frames.forEach((f) => (f.time += 2));
        assert.notStrictEqual(verifyCidSegments(old, next, [segment]).status, "accepted");
    });

    it("does not weaken hard preview and duration prerequisites", () => {
        const old = preview();
        assert.notStrictEqual(verifyCidSegments(old, old, [segment]).status, "accepted");
        const next = clone(old);
        next.duration++;
        assert.strictEqual(verifyCidSegments(old, next, [segment]).reason, "duration_mismatch");
    });
});
