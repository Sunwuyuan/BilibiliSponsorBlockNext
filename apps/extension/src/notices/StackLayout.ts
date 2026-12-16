/** Measurements are bottom-to-top. An upper card's detail occupies the gap below it. */
export function stackOffsets(
    cards: readonly { header: number; detailGap: number }[],
    reserve: number,
    gap: number,
): number[] {
    let offset = reserve;
    return cards.map((card, index) => {
        if (index > 0) offset += cards[index - 1].header + gap + card.detailGap;
        return offset;
    });
}

/** CSS and disposal scheduling consume the same durations. */
export const stackMotion = { move: 320, exit: 160, settle: 480 } as const;

/** Trim the virtual viewport to occupied card bounds; reserves stay in the math. */
export function occupiedViewport(
    available: number,
    bounds: readonly { top: number; bottom: number }[],
    below = 0,
): { top: number; bottom: number } {
    if (!bounds.length) return { top: 0, bottom: 0 };
    return {
        // Round outwards from the stack's bottom origin, preserving fractional
        // player heights without feeding animation noise into the next transition.
        top: Math.max(0, available - Math.ceil(Math.max(0, ...bounds.map((bound) => available - bound.top)))),
        bottom: Math.floor(Math.max(-below, Math.min(available, ...bounds.map((bound) => available - bound.bottom)))),
    };
}

/** Width bounds of a regular (non-compact) skip notice stack. */
export const stackWidthBounds = { min: 280, max: 440 } as const;

/**
 * Fit the stack to its widest card header instead of always using the maximum
 * width (#16). Returns undefined when nothing has been measured yet, so the CSS
 * default applies. The player-relative cap stays in CSS.
 */
export function fittedStackWidth(
    headerWidths: readonly number[],
    bounds: { min: number; max: number } = stackWidthBounds,
): number | undefined {
    const widths = headerWidths.filter((width) => Number.isFinite(width) && width > 0);
    if (!widths.length) return undefined;
    return Math.min(bounds.max, Math.max(bounds.min, Math.ceil(Math.max(...widths))));
}
