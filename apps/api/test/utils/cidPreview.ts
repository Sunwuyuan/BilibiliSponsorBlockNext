import { PreviewFingerprint } from "../../src/types/cidReplacement.model";

/** Deterministic generated RGB frames. No captured video data or network access. */
export function syntheticCidPreview({ seed = 0, duration = 600, interval = 5 } = {}): PreviewFingerprint {
    return {
        duration,
        imageUrls: [`https://i0.hdslb.com/generated-${seed}.jpg`],
        frames: Array.from({ length: Math.ceil(duration / interval) }, (_, i) => {
            let state = ((i + 1) * 2654435761 + seed) >>> 0;
            const pixels = Buffer.alloc(16 * 9 * 3);
            for (let j = 0; j < pixels.length; j++) {
                state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
                pixels[j] = state >>> 24;
            }
            return { time: i * interval, pixels: pixels.toString("base64") };
        }),
    };
}
