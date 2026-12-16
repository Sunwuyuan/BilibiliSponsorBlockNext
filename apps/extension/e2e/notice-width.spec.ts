import { expect, test } from "./fixtures/extension";
import {
    defaultMockBvid,
    defaultMockCid,
    pauseMockVideo,
    routeMockBilibiliVideoPage,
    setMockVideoTime,
} from "./support/bilibiliPage";
import { writeSyncStorage } from "./support/extensionStorage";
import { routeMockSponsorSegments } from "./support/sponsorBlockApi";
import { waitForBilibiliContentScript } from "./support/submissionNotice";

// #16: the skip notice used to always be 440px wide, even for a short title.
test("skip notice stack fits its header content instead of the maximum width", async ({
    extensionContext,
    extensionPage: page,
    extensionServiceWorker,
    sendContentMessage,
}) => {
    await writeSyncStorage(extensionServiceWorker, {
        skipOnSeekToSegment: true,
        noticeVisibilityMode: 2,
        skipNoticeDuration: 60,
        advanceSkipNotice: false,
        categorySelections: [{ name: "sponsor", option: 2 }],
    });
    await routeMockSponsorSegments(extensionContext, defaultMockBvid, [
        {
            segment: [5, 20],
            UUID: "width",
            category: "sponsor",
            actionType: "skip",
            cid: defaultMockCid,
            videoDuration: 120,
        },
    ]);
    await routeMockBilibiliVideoPage(page, { currentTime: 0, paused: false });
    await page.goto(`https://www.bilibili.com/video/${defaultMockBvid}/`);
    await waitForBilibiliContentScript(page, sendContentMessage);
    await expect
        .poll(
            async () =>
                (await sendContentMessage<{ sponsorTimes?: unknown[] }>({ message: "isInfoFound", updating: false }))
                    .sponsorTimes?.length,
        )
        .toBe(1);
    await page.mouse.move(1200, 700);
    await setMockVideoTime(page, 6, true);
    const card = page.locator(".sponsorSkipStackCard");
    await expect(card).toHaveCount(1);
    await pauseMockVideo(page);

    const stack = page.locator(".sponsorSkipStack");
    await expect.poll(async () => (await stack.boundingBox())?.width ?? 0).toBeLessThan(440);
    const geometry = await card.evaluate((el) => {
        const header = el.querySelector<HTMLElement>(".sponsorSkipStackHeader");
        const message = el.querySelector<HTMLElement>(".sponsorSkipMessage");
        const close = el.querySelector<HTMLElement>(".sponsorSkipNoticeCloseButton").getBoundingClientRect();
        const cardRect = el.getBoundingClientRect();
        return {
            width: cardRect.width,
            messageClipped: message.scrollWidth > message.clientWidth + 1,
            headerOverflow: header.scrollWidth > header.clientWidth + 1,
            closeInside: close.right <= cardRect.right + 0.5 && close.left >= cardRect.left,
        };
    });
    expect(geometry.width).toBeGreaterThanOrEqual(280);
    expect(geometry.messageClipped).toBe(false);
    expect(geometry.headerOverflow).toBe(false);
    expect(geometry.closeInside).toBe(true);
});
