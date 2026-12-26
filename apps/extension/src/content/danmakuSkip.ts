import { getFormattedTime } from "../utils/formating";
import { getPlayerSurface } from "../player/PlayerSurface";
import { CONTENT_EVENTS } from "./app/events";
import { DEFAULT_CATEGORY } from "../utils/categoryUtils";
import Config from "../config";
import { contentState } from "./state";
import { ActionType, Category, SegmentUUID, SponsorHideType, SponsorSourceType, SponsorTime } from "../types";
import { addCleanupListener } from "../utils/cleanup";
import { parseTargetTimeFromDanmaku } from "../utils/danmakusUtils";
import { getCid, getVideo } from "../utils/video";
import { generateUserID } from "../utils/setup";
import { getContentApp } from "./app";

let danmakuObserver: MutationObserver = null;
const processedDanmaku = new Set<string>();

type Match = SponsorTime & { description: string; segment: [number, number] };
const matches = new Map<string, Match>();
const ignored = new Set<string>();
let notice: HTMLElement | undefined;
const timers = new Set<ReturnType<typeof setTimeout>>();

export function getDanmakuMatches(): Match[] {
    return Config.config.enableDanmakuSkip && !Config.config.disableSkipping ? [...matches.values()] : [];
}

function resetMatches() {
    timers.forEach(clearTimeout);
    timers.clear();
    notice?.remove();
    notice = undefined;
    processedDanmaku.clear();
    matches.clear();
    ignored.clear();
}

function schedule(fn: () => void, delay: number) {
    const timer = setTimeout(() => {
        timers.delete(timer);
        fn();
    }, delay);
    timers.add(timer);
}

function showMatch(video: HTMLVideoElement, match: Match, skipped: boolean) {
    const surface = getPlayerSurface(video);
    const host = surface.overlayHost(video);
    if (!host) return;
    notice?.remove();
    const panel = host.ownerDocument.createElement("div");
    notice = panel;
    panel.className = "bsb-danmaku-match";
    panel.style.bottom = `${surface.noticeLayout(host).bottom}px`;
    const text = host.ownerDocument.createElement("div");
    text.textContent = `${chrome.i18n.getMessage("category_danmaku")} · ${match.description}`;
    panel.append(text);
    const button = (key: string, click: () => void) => {
        const element = host.ownerDocument.createElement("button");
        element.type = "button";
        element.textContent = chrome.i18n.getMessage(key);
        element.onclick = (event) => {
            event.stopPropagation();
            if (video === getVideo() && matches.get(match.description) === match) click();
        };
        panel.append(element);
        return element;
    };
    const jump = button(skipped ? "danmakuUndo" : "danmakuJump", () => {
        video.currentTime = match.segment[skipped ? 0 : 1];
        skipped = !skipped;
        jump.textContent = chrome.i18n.getMessage(skipped ? "danmakuUndo" : "danmakuJump");
    });
    const remove = () => {
        ignored.add(match.description);
        matches.delete(match.description);
        panel.remove();
        void getContentApp().commands.execute("ui/updatePreviewBar", undefined);
    };
    button("danmakuIncorrect", () => {
        if (skipped) video.currentTime = match.segment[0];
        remove();
    }).title = chrome.i18n.getMessage("danmakuIgnoreHint");
    if (surface.supportsSubmission) {
        const edit = button("edit", () => {
            if (!panel.dataset.reviewing) {
                panel.dataset.reviewing = "true";
                const range = match.segment.map((time) => getFormattedTime(time, true)).join(" – ");
                text.textContent = `${chrome.i18n.getMessage("danmakuReview")} ${range}`;
                edit.textContent = chrome.i18n.getMessage("danmakuConfirmEdit");
                button("cancel", () => panel.remove());
                return;
            }
            const app = getContentApp();
            const segment: SponsorTime = {
                cid: match.cid,
                UUID: match.UUID,
                segment: [match.segment[0], match.segment[1]],
                category: DEFAULT_CATEGORY as Category,
                source: SponsorSourceType.Local,
                actionType: ActionType.Skip,
            };
            remove();
            contentState.previewedSegment = false;
            void app.commands.execute("segments/addSubmitting", { segment, source: "danmaku.edit" });
            if (!app.ui.getState().submissionNotice) void app.commands.execute("segment/openSubmissionMenu", undefined);
        });
    }
    host.append(panel);
    schedule(() => {
        if (!panel.dataset.reviewing) panel.remove();
    }, Config.config.skipNoticeDuration * 1000);
}

function checkDanmaku(text: string, offset: number, targetTime?: number | null) {
    const video = getVideo();
    if (!video || ignored.has(text) || matches.has(text) || contentState.channelWhitelisted) return;
    const getVirtualTime = () => getContentApp().commands.execute("skip/getVirtualTime", undefined) as number;
    if (targetTime === undefined) targetTime = parseTargetTimeFromDanmaku(text, getVirtualTime());
    if (targetTime === null || !Number.isFinite(targetTime)) return;

    const startTime = getVirtualTime() + offset;

    if (targetTime < startTime + 5) return;
    if (!Number.isFinite(video.duration) || targetTime > video.duration) return;

    if (
        Config.config.checkTimeDanmakuSkip &&
        (getContentApp().commands.execute("skip/isSegmentMarkedNearCurrentTime", { currentTime: startTime }) as boolean)
    ) {
        return;
    }

    const match: Match = {
        cid: getCid(),
        actionType: ActionType.Skip,
        segment: [startTime, targetTime],
        source: SponsorSourceType.Danmaku,
        UUID: generateUserID() as SegmentUUID,
        category: "danmaku" as Category,
        description: text,
        hidden: SponsorHideType.Visible,
    };
    if (notice?.isConnected && notice.dataset.reviewing) return;
    matches.set(text, match);
    void getContentApp().commands.execute("ui/updatePreviewBar", undefined);
    schedule(
        () => {
            if (
                (notice?.isConnected && notice.dataset.reviewing) ||
                getVideo() !== video ||
                match.cid !== getCid() ||
                !Config.config.enableDanmakuSkip ||
                Config.config.disableSkipping ||
                contentState.channelWhitelisted ||
                Math.abs(video.currentTime - startTime) > 2
            )
                return;
            const auto = Config.config.enableAutoSkipDanmakuSkip;
            if (auto) video.currentTime = match.segment[1];
            if (auto || Config.config.enableMenuDanmakuSkip) showMatch(video, match, auto);
        },
        (offset * 1000) / (video.playbackRate || 1),
    );
}

export function danmakuForSkip(): void {
    if (
        (!Config.config.enableDanmakuSkip && !Config.config.enableClickableTimeDanmaku) ||
        Config.config.disableSkipping
    )
        return;
    if (danmakuObserver) return;

    const targetNode = document.querySelector(".bpx-player-row-dm-wrap");
    if (!targetNode) return;
    const timeAttribute = "data-bsb-jump-time";
    const style = document.createElement("style");
    style.textContent =
        "[" +
        timeAttribute +
        "] { text-decoration: underline !important; cursor: pointer !important; pointer-events: auto !important; }";
    document.head.appendChild(style);
    const onClick = (event: MouseEvent) => {
        if (!Config.config.enableClickableTimeDanmaku || Config.config.disableSkipping) return;
        const target = (event.target as Element)?.closest<HTMLElement>("[" + timeAttribute + "]");
        const video = getVideo();
        if (
            !target ||
            !video ||
            !target.classList.contains("bili-danmaku-x-show") ||
            target.dataset.bsbJumpText !== target.textContent
        )
            return;
        const time = Number(target.getAttribute(timeAttribute));
        if (!Number.isFinite(time) || time < 0 || time > video.duration) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        video.currentTime = time;
    };
    targetNode.addEventListener("click", onClick, true);
    const config = { attributes: true, attributeFilter: ["class", "style"], subtree: true };
    const callback = (mutationsList: MutationRecord[]) => {
        if (
            (!Config.config.enableDanmakuSkip && !Config.config.enableClickableTimeDanmaku) ||
            Config.config.disableSkipping
        )
            return;
        for (const mutation of mutationsList) {
            const target = mutation.target as HTMLElement;
            if (mutation.type === "attributes" && target.classList.contains("bili-danmaku-x-dm")) {
                const content = mutation.target.textContent;
                if (target.classList.contains("bili-danmaku-x-show")) {
                    if (Config.config.enableClickableTimeDanmaku && content && target.dataset.bsbJumpText !== content) {
                        const video = getVideo();
                        const currentTime = Config.config.enableDanmakuSkip
                            ? (getContentApp().commands.execute("skip/getVirtualTime", undefined) as number)
                            : (video?.currentTime ?? 0);
                        const time = parseTargetTimeFromDanmaku(content, currentTime);
                        target.dataset.bsbJumpText = content;
                        if (video && time !== null && Number.isFinite(time) && time >= 0 && time <= video.duration) {
                            target.setAttribute(timeAttribute, String(time));
                        } else {
                            target.removeAttribute(timeAttribute);
                        }
                    }
                    if (targetNode.classList.contains("bili-danmaku-x-paused")) continue;
                    if (!Config.config.enableDanmakuSkip || !content || processedDanmaku.has(content)) {
                        continue;
                    }
                    let matchedTime: number | null | undefined;
                    if (Config.config.enableClickableTimeDanmaku && target.dataset.bsbJumpText === content) {
                        const time = target.getAttribute(timeAttribute);
                        matchedTime = time === null ? null : Number(time);
                    }
                    processedDanmaku.add(content);
                    const offset = target.classList.contains("bili-danmaku-x-center") ? 0.3 : 1;
                    checkDanmaku(content, offset, matchedTime);
                } else {
                    target.removeAttribute(timeAttribute);
                    delete target.dataset.bsbJumpText;
                    if (!content || processedDanmaku.has(content)) {
                        processedDanmaku.delete(content);
                    }
                }
            }
        }
    };
    danmakuObserver = new MutationObserver(callback);
    danmakuObserver.observe(targetNode, config);
    const off = getContentApp().bus.on(CONTENT_EVENTS.VIDEO_RESET_REQUESTED, resetMatches);
    addCleanupListener(() => {
        off();
        resetMatches();
        if (danmakuObserver) {
            danmakuObserver.disconnect();
            danmakuObserver = null;
            processedDanmaku.clear();
            targetNode.removeEventListener("click", onClick, true);
            targetNode.querySelectorAll<HTMLElement>("[data-bsb-jump-text]").forEach((target) => {
                target.removeAttribute(timeAttribute);
                delete target.dataset.bsbJumpText;
            });
            style.remove();
            return;
        }
    });
}
