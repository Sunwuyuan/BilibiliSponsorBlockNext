import { PreviewFrame, PreviewPairEvidence } from "../../types/cidReplacement.model";

interface ImageFeature {
    pixels: number[];
    gray: number[];
    contrast: number;
}
export interface FrameFeature {
    time: number;
    variants: ImageFeature[];
    histogram: number[];
}

export function pixelDistance(a: ArrayLike<number>, b: ArrayLike<number>): number {
    let sum = 0;
    for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
    return sum / a.length;
}

function imageFeature(pixels: number[]): ImageFeature {
    const gray = Array.from({ length: 144 }, (_, i) => pixels[i * 3] * 0.299 + pixels[i * 3 + 1] * 0.587 + pixels[i * 3 + 2] * 0.114);
    const mean = gray.reduce((a, b) => a + b, 0) / gray.length;
    const contrast = Math.sqrt(gray.reduce((sum, p) => sum + (p - mean) ** 2, 0) / gray.length);
    return { pixels, gray, contrast };
}

/** Small centred crops tolerate modest framing changes, not arbitrary object rearrangement. */
export function frameFeature(frame: PreviewFrame): FrameFeature {
    const pixels = [...Buffer.from(frame.pixels, "base64")];
    const variants = [imageFeature(pixels)];
    for (const inset of [0.6, 1.2]) {
        const cropped: number[] = [];
        for (let y = 0; y < 9; y++)
            for (let x = 0; x < 16; x++) {
                const sx = inset + ((x + 0.5) * (16 - inset * 2)) / 16 - 0.5;
                const sy = (inset * 9) / 16 + ((y + 0.5) * (9 - (inset * 18) / 16)) / 9 - 0.5;
                const x0 = Math.floor(sx),
                    y0 = Math.floor(sy),
                    dx = sx - x0,
                    dy = sy - y0;
                for (let c = 0; c < 3; c++) {
                    const p = (xx: number, yy: number) => pixels[(Math.min(8, yy) * 16 + Math.min(15, xx)) * 3 + c];
                    cropped.push(
                        p(x0, y0) * (1 - dx) * (1 - dy) +
                            p(x0 + 1, y0) * dx * (1 - dy) +
                            p(x0, y0 + 1) * (1 - dx) * dy +
                            p(x0 + 1, y0 + 1) * dx * dy,
                    );
                }
            }
        variants.push(imageFeature(cropped));
    }
    // Soft bins avoid discontinuities when compression moves a colour across a bin boundary.
    const histogram = Array<number>(24).fill(0);
    for (let i = 0; i < pixels.length; i++) {
        const position = (pixels[i] * 7) / 255,
            low = Math.floor(position),
            weight = position - low,
            channel = (i % 3) * 8;
        histogram[channel + low] += (1 - weight) / 144;
        if (low < 7) histogram[channel + low + 1] += weight / 144;
    }
    return { time: frame.time, variants, histogram };
}

function correlation(a: number[], b: number[]): number {
    const ma = a.reduce((x, y) => x + y, 0) / a.length,
        mb = b.reduce((x, y) => x + y, 0) / b.length;
    let aa = 0,
        bb = 0,
        ab = 0;
    for (let i = 0; i < a.length; i++) {
        aa += (a[i] - ma) ** 2;
        bb += (b[i] - mb) ** 2;
        ab += (a[i] - ma) * (b[i] - mb);
    }
    return aa && bb ? ab / Math.sqrt(aa * bb) : 0;
}

export function compareFrames(a: FrameFeature, b: FrameFeature): PreviewPairEvidence {
    let best: PreviewPairEvidence,
        bestScore = -Infinity;
    const colorSimilarity = a.histogram.reduce((sum, x, i) => sum + Math.sqrt(x * b.histogram[i]), 0) / 3;
    for (const [ai, bi] of [
        [0, 0],
        [1, 0],
        [2, 0],
        [0, 1],
        [0, 2],
    ]) {
        const x = a.variants[ai],
            y = b.variants[bi];
        const informative = x.contrast >= 8 && y.contrast >= 8;
        const difference = pixelDistance(x.pixels, y.pixels);
        const ncc = informative ? correlation(x.gray, y.gray) : 0;
        const kind = informative
            ? ncc >= 0.9 && difference <= 24
                ? "strong"
                : ncc >= 0.75 && difference <= 28
                  ? "similar"
                  : ncc >= 0.25 && difference <= 45 && colorSimilarity >= 0.95
                    ? "appearance"
                    : "different"
            : difference <= 3
              ? "similar"
              : "different";
        const rank = { strong: 3, similar: 2, appearance: 1, different: 0 }[kind];
        const score = rank + ncc * 0.1 - difference / 1000;
        if (score > bestScore) {
            bestScore = score;
            best = { oldTime: a.time, newTime: b.time, kind, informative, correlation: ncc, difference, colorSimilarity };
        }
    }
    return best;
}

/** Pair by timestamps, never by similarity: a different image must not be discarded
 * in favour of a prettier match. Exact timestamps take priority, then pair count,
 * then distance within the existing three-second sampling tolerance.
 * No segment time is shifted by this search. */
export function alignPreviews(old: FrameFeature[], next: FrameFeature[]): PreviewPairEvidence[] {
    const width = next.length + 1;
    const trace = new Uint8Array((old.length + 1) * width);
    const candidates: Map<number, PreviewPairEvidence>[] = old.map((frame) => {
        const row = new Map<number, PreviewPairEvidence>();
        for (let j = 0; j < next.length; j++) {
            if (Math.abs(frame.time - next[j].time) <= 3) row.set(j, compareFrames(frame, next[j]));
        }
        return row;
    });
    let previous = new Float64Array(width);
    for (let i = 1; i <= old.length; i++) {
        const current = new Float64Array(width);
        for (let j = 1; j <= next.length; j++) {
            let value = previous[j],
                direction = 1;
            if (current[j - 1] > value) {
                value = current[j - 1];
                direction = 2;
            }
            const pair = candidates[i - 1].get(j - 1);
            if (pair) {
                const distance = Math.abs(pair.oldTime - pair.newTime);
                // At most 1200 frames: one exact pair outweighs every non-exact pair;
                // one additional pair outweighs every accumulated distance penalty.
                const diagonal = previous[j - 1] + (distance === 0 ? 1e8 : 1e4 - distance);
                if (diagonal >= value) {
                    value = diagonal;
                    direction = 3;
                }
            }
            current[j] = value;
            trace[i * width + j] = direction;
        }
        previous = current;
    }
    const pairs: PreviewPairEvidence[] = [];
    let i = old.length,
        j = next.length;
    while (i > 0 && j > 0) {
        const direction = trace[i * width + j];
        if (direction === 3) {
            pairs.push(candidates[i - 1].get(j - 1));
            i--;
            j--;
        } else if (direction === 1) i--;
        else j--;
    }
    return pairs.reverse();
}

export const structuralPair = (pair: PreviewPairEvidence): boolean => pair.kind === "strong" || pair.kind === "similar";
