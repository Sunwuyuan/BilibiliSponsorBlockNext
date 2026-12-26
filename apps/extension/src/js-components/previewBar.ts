import Config from "../config";
import { ChapterVote } from "../render/ChapterVote";
import { ActionType, SponsorHideType, SponsorSourceType, SponsorTime } from "../types";
import { DEFAULT_CATEGORY, shortCategoryName } from "../utils/categoryUtils";
import { getFormattedTime } from "../utils/formating";

import {
    clipTimelineSegments,
    SegmentOverlayRenderer,
    TimelineSegment as PreviewBarSegment,
} from "../player/SegmentOverlayRenderer";
import type { TimelineTarget, TimelineTooltip } from "../player/TimelineAdapter";

const TOOLTIP_VISIBLE_CLASS = "sponsorCategoryTooltipVisible";

export type { TimelineSegment as PreviewBarSegment } from "../player/SegmentOverlayRenderer";

class PreviewBar {
    private renderer = new SegmentOverlayRenderer();
    private tooltipTarget?: TimelineTooltip;
    private disposeTooltip?: () => void;
    categoryTooltip?: HTMLDivElement;
    categoryTooltipContainer?: HTMLElement;
    lastSmallestSegment: Record<string, { index: number; segment: PreviewBarSegment }> = {};
    segments: PreviewBarSegment[] = [];
    existingChapters: PreviewBarSegment[] = [];
    videoDuration = 0;

    constructor(
        public chapterVote: ChapterVote = null,
        private onQuickJump?: (segment: PreviewBarSegment) => void,
    ) {}

    syncTargets(targets: TimelineTarget[]): void {
        this.renderer.sync(targets);
        const tooltip = targets.find((target) => target.tooltip)?.tooltip;
        if (
            tooltip?.seekBar !== this.tooltipTarget?.seekBar ||
            tooltip?.anchor !== this.tooltipTarget?.anchor ||
            (tooltip && !this.categoryTooltip?.isConnected)
        )
            this.setupHoverText(tooltip);
    }

    setupHoverText(target?: TimelineTooltip): void {
        this.disposeTooltip?.();
        this.disposeTooltip = undefined;
        this.categoryTooltip?.remove();
        this.categoryTooltip = undefined;
        this.categoryTooltipContainer?.classList.remove(TOOLTIP_VISIBLE_CLASS);
        this.categoryTooltipContainer = undefined;
        this.tooltipTarget = target;
        if (!target) return;

        const tooltip = target.container.ownerDocument.createElement("div");
        tooltip.id = "sponsorTooltip";
        tooltip.style.display = "none";
        tooltip.className = `${target.className} sponsorCategoryTooltip`;
        target.anchor.after(tooltip);
        this.categoryTooltip = tooltip;
        this.categoryTooltipContainer = target.container;
        let mouseOnSeekBar = false;
        let suppressNextShiftClick = false;
        const resolveHoveredSegment = (event: MouseEvent): PreviewBarSegment | null => {
            const bounds = target.seekBar.getBoundingClientRect();
            if (bounds.width <= 0) return null;
            const time = this.decimalToTime((event.clientX - bounds.x) / bounds.width);
            return this.getSmallestSegment(time, this.segments);
        };
        const enter = () => {
            mouseOnSeekBar = true;
        };
        const leave = () => {
            mouseOnSeekBar = false;
            this.setTooltipTitle(null, tooltip);
            suppressNextShiftClick = false;
        };
        const move = (event: MouseEvent) => {
            if (!mouseOnSeekBar || !chrome.runtime?.id) return;
            this.setTooltipTitle(resolveHoveredSegment(event), tooltip);
        };
        const onMouseDownCapture = (event: MouseEvent) => {
            if (!event.shiftKey || event.button !== 0 || !this.onQuickJump || !chrome.runtime?.id) return;
            const segment = resolveHoveredSegment(event);
            if (!segment) return;
            event.preventDefault();
            event.stopImmediatePropagation();
            suppressNextShiftClick = true;
            this.onQuickJump(segment);
        };
        const onClickCapture = (event: MouseEvent) => {
            if (!event.shiftKey || event.button !== 0 || !this.onQuickJump || !chrome.runtime?.id) {
                suppressNextShiftClick = false;
                return;
            }
            if (suppressNextShiftClick) {
                suppressNextShiftClick = false;
                event.preventDefault();
                event.stopImmediatePropagation();
                return;
            }
            const segment = resolveHoveredSegment(event);
            if (!segment) return;
            event.preventDefault();
            event.stopImmediatePropagation();
            this.onQuickJump(segment);
        };
        target.seekBar.addEventListener("mouseenter", enter);
        target.seekBar.addEventListener("mouseleave", leave);
        target.seekBar.addEventListener("mousemove", move);
        target.seekBar.addEventListener("mousedown", onMouseDownCapture, true);
        target.seekBar.addEventListener("click", onClickCapture, true);
        this.disposeTooltip = () => {
            target.seekBar.removeEventListener("mouseenter", enter);
            target.seekBar.removeEventListener("mouseleave", leave);
            target.seekBar.removeEventListener("mousemove", move);
            target.seekBar.removeEventListener("mousedown", onMouseDownCapture, true);
            target.seekBar.removeEventListener("click", onClickCapture, true);
        };
    }

    private getMessage(key: string): string {
        return typeof chrome !== "undefined" && typeof chrome.i18n?.getMessage === "function"
            ? chrome.i18n.getMessage(key) || ""
            : "";
    }

    private formatDuration(seconds: number): string {
        const clamped = Math.max(0, seconds);
        if (clamped < 60) {
            return `${Math.round(clamped)}s`;
        }
        return getFormattedTime(clamped) ?? `${Math.round(clamped)}s`;
    }

    private setTooltipTitle(segment: PreviewBarSegment | null, tooltip: HTMLElement): void {
        if (!segment) {
            tooltip.style.display = "none";
            tooltip.replaceChildren();
            return;
        }

        const doc = tooltip.ownerDocument;
        tooltip.replaceChildren();
        tooltip.style.removeProperty("display");

        const header = doc.createElement("div");
        header.className = "sponsorTooltipHeader";

        const categoryKey = (segment.unsubmitted ? "preview-" : "") + segment.category;
        const barColor = Config.config?.barTypes?.[categoryKey]?.color;
        const dot = doc.createElement("span");
        dot.className = "sponsorTooltipDot";
        if (barColor) dot.style.backgroundColor = barColor;
        header.append(dot);

        const name = shortCategoryName(segment.category);
        const unsubmittedPrefix = segment.unsubmitted ? this.getMessage("unsubmitted") : "";
        const categoryEl = doc.createElement("span");
        categoryEl.className = "sponsorTooltipCategory";
        categoryEl.textContent = unsubmittedPrefix ? `${unsubmittedPrefix} ${name}` : name;
        header.append(categoryEl);

        const [start, end] = segment.segment;
        const isPoint = segment.actionType === ActionType.Poi || end === undefined || end <= start;
        const startText = getFormattedTime(start);
        if (startText !== null) {
            const timeEl = doc.createElement("span");
            timeEl.className = "sponsorTooltipTime";
            if (isPoint) {
                timeEl.textContent = startText;
            } else {
                const endText = getFormattedTime(end);
                timeEl.textContent =
                    endText !== null ? `${startText} - ${endText} (${this.formatDuration(end - start)})` : startText;
            }
            header.append(timeEl);
        }

        tooltip.append(header);

        const trimmedDescription = typeof segment.description === "string" ? segment.description.trim() : "";
        if (trimmedDescription) {
            const descEl = doc.createElement("div");
            descEl.className = "sponsorTooltipDescription";
            descEl.textContent = trimmedDescription;
            tooltip.append(descEl);
        }

        if (this.onQuickJump) {
            const hintText = this.getMessage(isPoint ? "timelineHoverJumpPoi" : "timelineHoverJumpEnd");
            if (hintText) {
                const hintEl = doc.createElement("div");
                hintEl.className = "sponsorTooltipHint";
                hintEl.textContent = hintText;
                tooltip.append(hintEl);
            }
        }
    }

    clear(): void {
        this.segments = [];
        this.lastSmallestSegment = {};
        this.renderer.render([], this.videoDuration);
        this.chapterVote?.setVisibility(false);
    }

    set(segments: PreviewBarSegment[], videoDuration: number): void {
        this.videoDuration = Number.isFinite(videoDuration) && videoDuration > 0 ? videoDuration : 0;
        this.segments = clipTimelineSegments(segments, this.videoDuration);
        this.lastSmallestSegment = {};
        this.renderer.render(this.segments, this.videoDuration);
    }

    updateChapterText(segments: SponsorTime[], submittingSegments: SponsorTime[], currentTime: number): SponsorTime[] {
        if (
            !Config.config.showSegmentNameInChapterBar ||
            ((!segments || segments.length <= 0) && submittingSegments?.length <= 0)
        ) {
            const chaptersContainer = this.getChaptersContainer();
            if (chaptersContainer) {
                chaptersContainer.querySelector(".sponsorChapterText")?.remove();
                const chapterTitle = chaptersContainer.querySelector(".ytp-chapter-title-content") as HTMLDivElement;

                chapterTitle.style.removeProperty("display");
                chaptersContainer.classList.remove("sponsorblock-chapter-visible");
            }

            return [];
        }

        segments ??= [];
        if (submittingSegments?.length > 0) segments = segments.concat(submittingSegments);
        const activeSegments = segments.filter((segment) => {
            return (
                segment.hidden === SponsorHideType.Visible &&
                segment.segment[0] <= currentTime &&
                segment.segment[1] > currentTime &&
                segment.category !== DEFAULT_CATEGORY
            );
        });

        this.setActiveSegments(activeSegments);
        return activeSegments;
    }

    /**
     * Adds the text to the chapters slot if not filled by default
     */
    private setActiveSegments(segments: SponsorTime[]): void {
        const chaptersContainer = this.getChaptersContainer();

        if (chaptersContainer) {
            if (segments.length > 0) {
                chaptersContainer.classList.add("sponsorblock-chapter-visible");

                const chosenSegment = segments.sort((a, b) => {
                    return b.segment[0] - a.segment[0];
                })[0];

                const chapterButton = this.getChapterButton(chaptersContainer);
                chapterButton.classList.remove("ytp-chapter-container-disabled");
                chapterButton.disabled = false;

                const chapterTitle = chaptersContainer.querySelector(".ytp-chapter-title-content") as HTMLDivElement;
                chapterTitle.style.display = "none";

                const chapterCustomText = (chapterTitle.parentElement.querySelector(".sponsorChapterText") ||
                    (() => {
                        const elem = document.createElement("div");
                        chapterTitle.parentElement.insertBefore(elem, chapterTitle);
                        elem.classList.add("sponsorChapterText");
                        return elem;
                    })()) as HTMLDivElement;
                chapterCustomText.innerText = shortCategoryName(chosenSegment.category);

                // if (chosenSegment.actionType !== ActionType.Chapter) {
                //     chapterTitle.classList.add("sponsorBlock-segment-title");
                // } else {
                chapterTitle.classList.remove("sponsorBlock-segment-title");
                // }

                if (chosenSegment.source === SponsorSourceType.Server) {
                    const chapterVoteContainer = this.chapterVote.getContainer();
                    if (!chapterButton.contains(chapterVoteContainer)) {
                        const oldVoteContainers = document.querySelectorAll("#chapterVote");
                        if (oldVoteContainers.length > 0) {
                            oldVoteContainers.forEach((oldVoteContainer) => oldVoteContainer.remove());
                        }

                        chapterButton.insertBefore(chapterVoteContainer, this.getChapterChevron());
                    }

                    this.chapterVote.setVisibility(true);
                    this.chapterVote.setSegment(chosenSegment);
                } else {
                    this.chapterVote.setVisibility(false);
                }
            } else {
                chaptersContainer.querySelector(".sponsorChapterText")?.remove();
                const chapterTitle = chaptersContainer.querySelector(".ytp-chapter-title-content") as HTMLDivElement;

                chapterTitle.style.removeProperty("display");
                chaptersContainer.classList.remove("sponsorblock-chapter-visible");

                this.chapterVote.setVisibility(false);
            }
        }
    }

    private getChaptersContainer(): HTMLElement {
        return document.querySelector(".ytp-chapter-container") as HTMLElement;
    }

    private getChapterButton(chaptersContainer: HTMLElement): HTMLButtonElement {
        return (chaptersContainer ?? this.getChaptersContainer())?.querySelector(
            "button.ytp-chapter-title",
        ) as HTMLButtonElement;
    }

    remove(): void {
        this.renderer.remove();
        this.setupHoverText();
    }

    intervalToPercentage(startTime: number, endTime: number) {
        return `${this.intervalToDecimal(startTime, endTime) * 100}%`;
    }

    intervalToDecimal(startTime: number, endTime: number) {
        return this.timeToDecimal(endTime) - this.timeToDecimal(startTime);
    }

    timeToPercentage(time: number): string {
        return `${this.timeToDecimal(time) * 100}%`;
    }

    timeToRightPercentage(time: number): string {
        return `${(1 - this.timeToDecimal(time)) * 100}%`;
    }

    timeToDecimal(time: number): number {
        return this.decimalTimeConverter(time, true);
    }

    decimalToTime(decimal: number): number {
        return this.decimalTimeConverter(decimal, false);
    }

    /**
     * Decimal to time or time to decimal
     */
    decimalTimeConverter(value: number, isTime: boolean): number {
        if (isTime) {
            return Math.min(1, value / this.videoDuration);
        } else {
            return Math.max(0, value * this.videoDuration);
        }
    }

    /*
     * Approximate size on preview bar for smallest element (due to &nbsp)
     */
    getMinimumSize(showLarger = false): number {
        return this.videoDuration * (showLarger ? 0.006 : 0.003);
    }

    private getSmallestSegment(timeInSeconds: number, segments: PreviewBarSegment[]): PreviewBarSegment | null {
        let bestSegment: PreviewBarSegment | null = null;
        let smallestLength = Infinity;

        for (let i = 0; i < segments.length; i++) {
            const seg = segments[i];
            const [rawStart, rawEnd] = seg.segment;
            const endVal = rawEnd ?? rawStart;
            const segmentLength = Math.max(0, endVal - rawStart);
            const minSize = this.getMinimumSize(seg.showLarger);

            const startTime = segmentLength !== 0 ? rawStart : Math.floor(rawStart);
            const endTime = segmentLength > minSize ? endVal : Math.ceil(rawStart + minSize);
            if (startTime <= timeInSeconds && endTime >= timeInSeconds && segmentLength < smallestLength) {
                smallestLength = segmentLength;
                bestSegment = seg;
            }
        }

        return bestSegment;
    }

    private getChapterChevron(): HTMLElement {
        return document.querySelector(".ytp-chapter-title-chevron");
    }
}

export default PreviewBar;
