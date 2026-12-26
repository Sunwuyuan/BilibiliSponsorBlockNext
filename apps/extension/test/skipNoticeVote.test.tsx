/** @jest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, Root } from "react-dom/client";
import { createContentApp } from "../src/content/app";
import SkipNoticeComponent from "../src/components/SkipNoticeComponent";
import { RuleCard } from "../src/content/skipRules/types";
import PopupSegment from "../src/popup/VideoInfo/PopupSegment";
import { ActionType, Category, SegmentUUID, SponsorHideType, SponsorSourceType, SponsorTime } from "../src/types";

jest.mock("../src/config", () => ({
    __esModule: true,
    default: {
        configSyncListeners: [],
        config: {
            colorPalette: { red: "#ff0000", white: "#ffffff", locked: "#ffc83d" },
            barTypes: new Proxy({}, { get: () => ({ color: "#00d400" }) }),
            skipNoticeDuration: 4,
            noticeVisibilityMode: 0,
            isVip: false,
            skipKeybind: { key: "Enter" },
        },
    },
}));

jest.mock("../src/content/skipRules/bridge", () => ({
    isRuleEngineEnabled: () => true,
    getRuleRuntime: () => ({
        action: jest.fn(),
        toggleSkip: jest.fn(),
    }),
}));

jest.mock("../src/render/SkipNoticeStack", () => ({
    registerStackCard: () => () => undefined,
    setStackCardExpanded: jest.fn(),
    expandStackCard: jest.fn(),
}));

jest.mock("../src/utils/video", () => ({
    getVideo: () => null,
    getCid: () => "1",
}));

const ruleCard: RuleCard = {
    show: true,
    clock: { kind: "display" },
    visit: 1,
    phase: "completed",
    automatic: true,
};

function makeSegment(actionType: ActionType, category: string, uuid = "seg-1"): SponsorTime {
    return {
        UUID: uuid as SegmentUUID,
        cid: "1" as never,
        segment: [10, 20],
        category: category as Category,
        actionType,
        source: SponsorSourceType.Server,
    } as unknown as SponsorTime;
}

describe("SkipNoticeComponent category vote options", () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        Object.assign(globalThis, {
            IS_REACT_ACT_ENVIRONMENT: true,
            chrome: {
                i18n: {
                    getMessage: jest.fn((key: string) => key),
                },
                runtime: {
                    getURL: jest.fn((path: string) => path),
                },
            },
        });
        createContentApp();
        container = document.createElement("div");
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(async () => {
        await act(async () => {
            root.unmount();
        });
        container.remove();
    });

    async function renderNotice(segments: SponsorTime[]) {
        const voteMock = jest.fn();
        const noticeRef = React.createRef<SkipNoticeComponent>();
        const contentContainer = (() => ({
            vote: voteMock,
            dontShowNoticeAgain: jest.fn(),
            sponsorTimesSubmitting: [],
            resetSponsorSubmissionNotice: jest.fn(),
            updateEditButtonsOnPlayer: jest.fn(),
            addSubmittingSegment: jest.fn(),
            replaceSubmittingSegments: jest.fn(),
            removeSubmittingSegment: jest.fn(),
            previewTime: jest.fn(),
            videoInfo: null,
            getRealCurrentTime: () => 0,
            lockedCategories: [],
            channelIDInfo: { id: "", name: "" },
        })) as never;

        await act(async () => {
            root.render(
                <SkipNoticeComponent
                    autoSkip={true}
                    ref={noticeRef}
                    ruleCard={ruleCard}
                    segments={segments}
                    contentContainer={contentContainer}
                    closeListener={jest.fn()}
                    onInteractionChange={jest.fn()}
                    id="test-notice"
                    revision={1}
                />,
            );
        });

        return { notice: noticeRef.current, voteMock };
    }

    async function openCategorySelector(): Promise<string[]> {
        const editBtn = container.querySelector(
            "#sponsorTimesDownvoteButtonsContainerCopyDownvotetest-notice",
        ) as HTMLButtonElement;
        expect(editBtn).not.toBeNull();
        await act(async () => {
            editBtn.click();
        });

        const incorrectCatBtn = Array.from(container.querySelectorAll("button")).find(
            (btn) => btn.textContent === "incorrectCategory",
        ) as HTMLButtonElement | undefined;
        expect(incorrectCatBtn).toBeDefined();
        await act(async () => {
            incorrectCatBtn.click();
        });

        const select = container.querySelector("#sponsorTimeCategoriestest-notice") as HTMLSelectElement;
        expect(select).not.toBeNull();
        return Array.from(select.options).map((opt) => opt.value);
    }

    test("ActionType.Skip segment exposes Skip-supported categories only", async () => {
        await renderNotice([makeSegment(ActionType.Skip, "sponsor")]);
        const options = await openCategorySelector();

        expect(options).toContain("sponsor");
        expect(options).toContain("padding");
        expect(options).toContain("music_offtopic");
        expect(options).not.toContain("jumpscare");
        expect(options).not.toContain("poi_highlight");
        expect(options).not.toContain("exclusive_access");
        expect(options).not.toContain("aigc");
    });

    test("ActionType.Mute segment exposes Mute-supported categories only", async () => {
        await renderNotice([makeSegment(ActionType.Mute, "jumpscare")]);
        const options = await openCategorySelector();

        expect(options).toContain("jumpscare");
        expect(options).toContain("sponsor");
        expect(options).not.toContain("padding");
        expect(options).not.toContain("music_offtopic");
        expect(options).not.toContain("poi_highlight");
        expect(options).not.toContain("aigc");
    });

    test("ActionType.Poi segment hides incorrectCategory when <= 1 eligible category exists", async () => {
        await renderNotice([makeSegment(ActionType.Poi, "poi_highlight")]);
        const editBtn = container.querySelector(
            "#sponsorTimesDownvoteButtonsContainerCopyDownvotetest-notice",
        ) as HTMLButtonElement;
        expect(editBtn).not.toBeNull();

        await act(async () => {
            editBtn.click();
        });

        const incorrectCatBtn = Array.from(container.querySelectorAll("button")).find(
            (btn) => btn.textContent === "incorrectCategory",
        );
        expect(incorrectCatBtn).toBeUndefined();
    });

    test("upvote -> undo button sends type=20 and updates message to voteUndone", async () => {
        const segment = makeSegment(ActionType.Skip, "sponsor", "seg-up-1");
        const { notice, voteMock } = await renderNotice([segment]);

        const upvoteBtn = container.querySelector(
            "#sponsorTimesDownvoteButtonsContainerUpvotetest-notice",
        ) as HTMLButtonElement;
        await act(async () => {
            upvoteBtn.click();
        });
        expect(voteMock).toHaveBeenCalledWith(1, "seg-up-1", undefined, notice);

        await act(async () => {
            notice.afterVote(segment, 1, undefined);
        });

        const undoBtn = container.querySelector("#sponsorTimesUndoVoteContainertest-notice") as HTMLButtonElement;
        expect(undoBtn).not.toBeNull();
        expect(undoBtn.textContent).toBe("undoVote");

        await act(async () => {
            undoBtn.click();
        });
        expect(voteMock).toHaveBeenCalledWith(20, "seg-up-1", undefined, notice);

        await act(async () => {
            notice.afterVote(segment, 20, undefined);
        });

        expect(container.querySelector("#sponsorTimesUndoVoteContainertest-notice")).toBeNull();
        expect(container.querySelector("#sponsorTimesVoteButtonInfoMessagetest-notice")?.textContent).toContain(
            "voteUndone",
        );
    });

    test("downvote -> ContinueVoting -> clicking downvote again sends type=20 and clears wiki link", async () => {
        const segment = makeSegment(ActionType.Skip, "sponsor", "seg-down-1");
        const { notice, voteMock } = await renderNotice([segment]);

        const downvoteBtn = container.querySelector(
            "#sponsorTimesDownvoteButtonsContainerDownvotetest-notice",
        ) as HTMLButtonElement;
        await act(async () => {
            downvoteBtn.click();
        });
        expect(voteMock).toHaveBeenCalledWith(0, "seg-down-1", undefined, notice);

        await act(async () => {
            notice.afterVote(segment, 0, undefined);
        });
        expect(container.textContent).toContain("OpenCategoryWikiPage");

        const continueBtn = container.querySelector(
            "#sponsorTimesContinueVotingContainertest-notice",
        ) as HTMLButtonElement;
        await act(async () => {
            continueBtn.click();
        });

        const downvoteAfterContinue = container.querySelector(
            "#sponsorTimesDownvoteButtonsContainerDownvotetest-notice",
        ) as HTMLButtonElement;
        expect(downvoteAfterContinue.title).toBe("undoVote");

        await act(async () => {
            downvoteAfterContinue.click();
        });
        expect(voteMock).toHaveBeenCalledWith(20, "seg-down-1", undefined, notice);

        await act(async () => {
            notice.afterVote(segment, 20, undefined);
        });
        expect(container.textContent).not.toContain("OpenCategoryWikiPage");
        expect(container.querySelector("#sponsorTimesVoteButtonInfoMessagetest-notice")?.textContent).toContain(
            "voteUndone",
        );
    });

    test("PopupSegment toggles repeat upvote/downvote into type=20 undo votes", async () => {
        const segment: SponsorTime = {
            ...makeSegment(ActionType.Skip, "sponsor", "seg-popup-1"),
            hidden: SponsorHideType.Visible,
        };
        const sendTabMessageAsync = jest.fn(async () => ({ successType: 1, statusCode: 200, responseText: "" }));
        const messageApi = {
            success: jest.fn(),
            error: jest.fn(),
        };

        await act(async () => {
            root.render(
                <PopupSegment
                    segment={segment}
                    time={0}
                    messageApi={messageApi as never}
                    sendTabMessage={jest.fn()}
                    sendTabMessageAsync={sendTabMessageAsync}
                    copyToClipboard={jest.fn()}
                />,
            );
        });

        const getVoteButtons = () =>
            container.querySelectorAll<HTMLImageElement>(".sbVoteButtonsContainer .voteButton");

        await act(async () => {
            getVoteButtons()[0].click();
        });
        expect(sendTabMessageAsync).toHaveBeenLastCalledWith({
            message: "submitVote",
            type: 1,
            UUID: "seg-popup-1",
        });
        expect(messageApi.success).toHaveBeenLastCalledWith("voted");
        expect(getVoteButtons()[0].getAttribute("data-voted")).toBe("true");
        expect(getVoteButtons()[0].title).toBe("undoVote");

        await act(async () => {
            getVoteButtons()[0].click();
        });
        expect(sendTabMessageAsync).toHaveBeenLastCalledWith({
            message: "submitVote",
            type: 20,
            UUID: "seg-popup-1",
        });
        expect(messageApi.success).toHaveBeenLastCalledWith("voteUndone");
        expect(getVoteButtons()[0].getAttribute("data-voted")).toBeNull();

        await act(async () => {
            getVoteButtons()[1].click();
        });
        expect(sendTabMessageAsync).toHaveBeenLastCalledWith({
            message: "submitVote",
            type: 0,
            UUID: "seg-popup-1",
        });
        expect(container.querySelector(".summaryLabel")?.textContent).toContain("hiddenDueToDownvote");

        await act(async () => {
            getVoteButtons()[1].click();
        });
        expect(sendTabMessageAsync).toHaveBeenLastCalledWith({
            message: "submitVote",
            type: 20,
            UUID: "seg-popup-1",
        });
        expect(messageApi.success).toHaveBeenLastCalledWith("voteUndone");
        expect(container.querySelector(".summaryLabel")?.textContent).not.toContain("hiddenDueToDownvote");
    });
});
