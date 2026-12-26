/** @jest-environment jsdom */
import { PageTimelineAdapter } from "../src/player/TimelineAdapter";
import PreviewBar, { PreviewBarSegment } from "../src/js-components/previewBar";
import { ActionType } from "../src/types";

jest.mock("../src/config", () => ({
    __esModule: true,
    default: {
        config: {
            barTypes: {
                sponsor: { color: "#00d400", opacity: 0.7 },
                poi_highlight: { color: "#ff1684", opacity: 0.7 },
            },
        },
    },
}));
jest.mock("../src/utils/categoryUtils", () => ({ shortCategoryName: () => "Sponsor" }));

describe("preview bar in small players", () => {
    afterEach(() => {
        document.body.replaceChildren();
        jest.restoreAllMocks();
    });

    test("allows players without a hover preview popup", () => {
        const preview = new PreviewBar();
        expect(() => preview.setupHoverText()).not.toThrow();
    });

    test("maps hover positions using the displayed width of a scaled progress bar and renders rich tooltip", () => {
        document.body.innerHTML = `<div class="bpx-player-progress-area">
            <div class="bpx-player-progress-wrap"><div class="bpx-player-progress-popup">
                <div class="bpx-player-progress-preview"></div>
            </div></div></div>`;
        Object.defineProperty(globalThis, "chrome", {
            configurable: true,
            value: { runtime: { id: "test" }, i18n: { getMessage: (key: string) => key } },
        });
        const seekBar = document.querySelector(".bpx-player-progress-wrap") as HTMLElement;
        Object.defineProperty(seekBar, "clientWidth", { value: 800 });
        jest.spyOn(seekBar, "getBoundingClientRect").mockReturnValue({ x: 100, width: 320 } as DOMRect);
        const onQuickJump = jest.fn();
        const preview = new PreviewBar(null, onQuickJump);
        preview.videoDuration = 120;
        preview.segments = [
            {
                segment: [55, 65],
                category: "sponsor",
                actionType: ActionType.Skip,
                description: "品牌恰饭",
            } as PreviewBarSegment,
        ];
        preview.setupHoverText({
            seekBar,
            container: document.querySelector(".bpx-player-progress-popup"),
            anchor: document.querySelector(".bpx-player-progress-preview"),
            className: "bpx-player-progress-preview-time",
        });
        seekBar.dispatchEvent(new MouseEvent("mouseenter"));
        seekBar.dispatchEvent(new MouseEvent("mousemove", { clientX: 260 }));
        expect(preview.categoryTooltip.querySelector(".sponsorTooltipCategory").textContent).toBe("Sponsor");
        expect(preview.categoryTooltip.querySelector(".sponsorTooltipTime").textContent).toBe("0:55 - 1:05 (10s)");
        expect(preview.categoryTooltip.querySelector(".sponsorTooltipDescription").textContent).toBe("品牌恰饭");
        expect(preview.categoryTooltip.querySelector(".sponsorTooltipHint").textContent).toBe("timelineHoverJumpEnd");
        expect(preview.categoryTooltip.style.display).not.toBe("none");

        // Normal click without Shift does not trigger quick jump
        const plainClick = new MouseEvent("click", { clientX: 260, bubbles: true, cancelable: true });
        seekBar.dispatchEvent(plainClick);
        expect(onQuickJump).not.toHaveBeenCalled();
        expect(plainClick.defaultPrevented).toBe(false);

        // Shift+mousedown triggers quick jump once and suppresses follow-up click without double-triggering
        const shiftDown = new MouseEvent("mousedown", {
            clientX: 260,
            shiftKey: true,
            button: 0,
            bubbles: true,
            cancelable: true,
        });
        seekBar.dispatchEvent(shiftDown);
        expect(shiftDown.defaultPrevented).toBe(true);
        expect(onQuickJump).toHaveBeenCalledTimes(1);

        const followUpClick = new MouseEvent("click", {
            clientX: 260,
            shiftKey: true,
            button: 0,
            bubbles: true,
            cancelable: true,
        });
        seekBar.dispatchEvent(followUpClick);
        expect(followUpClick.defaultPrevented).toBe(true);
        expect(onQuickJump).toHaveBeenCalledTimes(1);

        // Standalone Shift+click also triggers quick jump
        const standaloneClick = new MouseEvent("click", {
            clientX: 260,
            shiftKey: true,
            button: 0,
            bubbles: true,
            cancelable: true,
        });
        seekBar.dispatchEvent(standaloneClick);
        expect(standaloneClick.defaultPrevented).toBe(true);
        expect(onQuickJump).toHaveBeenCalledTimes(2);
    });

    test("finds smaller overlapping segment even when longer segment appears earlier with a later start", () => {
        document.body.innerHTML = `<div class="bpx-player-progress-area">
            <div class="bpx-player-progress-wrap"><div class="bpx-player-progress-popup">
                <div class="bpx-player-progress-preview"></div>
            </div></div></div>`;
        Object.defineProperty(globalThis, "chrome", {
            configurable: true,
            value: { runtime: { id: "test" }, i18n: { getMessage: (key: string) => key } },
        });
        const seekBar = document.querySelector(".bpx-player-progress-wrap") as HTMLElement;
        jest.spyOn(seekBar, "getBoundingClientRect").mockReturnValue({ x: 0, width: 100 } as DOMRect);
        const preview = new PreviewBar();
        preview.set(
            [
                {
                    segment: [40, 90],
                    category: "selfpromo",
                    actionType: ActionType.Skip,
                    description: "outer",
                } as PreviewBarSegment,
                {
                    segment: [20, 45],
                    category: "sponsor",
                    actionType: ActionType.Skip,
                    description: "inner",
                } as PreviewBarSegment,
            ],
            100,
        );
        preview.setupHoverText({
            seekBar,
            container: document.querySelector(".bpx-player-progress-popup"),
            anchor: document.querySelector(".bpx-player-progress-preview"),
            className: "bpx-player-progress-preview-time",
        });
        seekBar.dispatchEvent(new MouseEvent("mouseenter"));
        seekBar.dispatchEvent(new MouseEvent("mousemove", { clientX: 42 }));
        expect(preview.categoryTooltip.querySelector(".sponsorTooltipDescription").textContent).toBe("inner");
    });
});

test("keeps mini-player colors synchronized and disconnects on removal", async () => {
    document.body.innerHTML = `<div class="bpx-player-container">
        <div class="bpx-player-progress"></div><div class="bpx-player-shadow-progress-area"></div>
        <div class="bpx-player-mini-progress"></div>
    </div>`;
    const preview = new PreviewBar();
    const video = document.createElement("video");
    document.querySelector(".bpx-player-container").append(video);
    preview.syncTargets(new PageTimelineAdapter(document).read(video).targets);
    const segment = { segment: [10, 30], category: "sponsor" } as PreviewBarSegment;
    preview.set([segment], 100);
    const mini = document.querySelector("#miniPreviewbar");
    expect(mini.children).toHaveLength(1);
    expect((mini.firstElementChild as HTMLElement).style.left).toBe("10%");
    preview.set([{ ...segment, segment: [40, 60], selectedSegment: true }], 100);
    expect(mini.children).toHaveLength(1);
    expect((mini.firstElementChild as HTMLElement).style.left).toBe("40%");
    expect(mini.firstElementChild.classList.contains("selectedSegment")).toBe(true);
    preview.clear();
    expect(mini.children).toHaveLength(0);
    preview.remove();
    const replacement = document.createElement("div");
    replacement.className = "bpx-player-mini-progress";
    document.querySelector(".bpx-player-mini-progress").replaceWith(replacement);
    await Promise.resolve();
    expect(document.querySelector("#miniPreviewbar")).toBeNull();
    document.body.replaceChildren();
});

test("clips truncated tails and excludes out-of-axis intervals and points across all player bars", () => {
    document.body.innerHTML = `<div class="bpx-player-container">
        <div class="bpx-player-progress"></div><div class="bpx-player-shadow-progress-area"></div>
        <div class="bpx-player-mini-progress"></div></div>`;
    const preview = new PreviewBar();
    const video = document.createElement("video");
    document.querySelector(".bpx-player-container").append(video);
    preview.syncTargets(new PageTimelineAdapter(document).read(video).targets);
    const make = (segment: [number, number]) => ({ segment, category: "sponsor" }) as PreviewBarSegment;
    const original = [make([730, 754]), make([745, 754]), make([750, 750]), make([30, 30])];
    preview.set(original, 742.8973333333333);
    for (const id of ["previewbar", "shadowPreviewbar", "miniPreviewbar"]) {
        const bars = document.querySelectorAll<HTMLElement>(`#${id} > li`);
        expect(bars).toHaveLength(2);
        expect(bars[0].style.right).toBe("0%");
        expect(parseFloat(bars[0].style.left)).toBeCloseTo((730 / 742.8973333333333) * 100, 3);
        expect(parseFloat(bars[1].style.left)).toBeCloseTo((30 / 742.8973333333333) * 100, 3);
    }
    expect(original[0].segment).toEqual([730, 754]);
    // An axis correction back to the full length restores the omitted marks.
    preview.set(original, 754);
    expect(document.querySelectorAll("#previewbar > li")).toHaveLength(4);
    preview.set(original, NaN);
    expect(document.querySelectorAll("#previewbar > li")).toHaveLength(0);
    preview.remove();
    document.body.replaceChildren();
});

test("retains the start mark of an unfinished submission on a finite native axis", () => {
    document.body.innerHTML = '<div class="bpx-player-progress"></div>';
    const preview = new PreviewBar();
    preview.syncTargets([
        { host: document.querySelector(".bpx-player-progress"), id: "previewbar", placement: "prepend" },
    ]);
    preview.set([{ segment: [40], category: "sponsor", unsubmitted: true } as unknown as PreviewBarSegment], 100);
    expect(document.querySelectorAll("#previewbar > li")).toHaveLength(1);
    expect((document.querySelector("#previewbar > li") as HTMLElement).style.left).toBe("40%");
    preview.remove();
    document.body.replaceChildren();
});
