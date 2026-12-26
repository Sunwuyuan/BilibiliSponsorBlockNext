import { expect, test } from "./fixtures/extension";
import { defaultMockBvid, defaultMockCid, routeMockBilibiliVideoPage, getMockVideoTime } from "./support/bilibiliPage";
import { routeMockSponsorSegments } from "./support/sponsorBlockApi";
import { writeSyncStorage, readLocalStorage } from "./support/extensionStorage";
import { waitForBilibiliContentScript } from "./support/submissionNotice";

test("danmaku feedback removes only the local mark and suppresses repeats", async ({
    extensionPage: page,
    extensionContext,
    extensionServiceWorker,
    sendContentMessage,
}) => {
    await writeSyncStorage(extensionServiceWorker, {
        enableDanmakuSkip: true,
        enableMenuDanmakuSkip: true,
        skipNoticeDuration: 10,
    });
    await routeMockBilibiliVideoPage(page, { paused: true });
    await routeMockSponsorSegments(extensionContext, defaultMockBvid, []);
    await page.goto(`https://www.bilibili.com/video/${defaultMockBvid}/`);
    await waitForBilibiliContentScript(page, sendContentMessage);
    const send = (text: string) =>
        page.locator(".bpx-player-row-dm-wrap").evaluate((host, text) => {
            const element = document.createElement("div");
            element.textContent = text;
            host.append(element);
            element.className = "bili-danmaku-x-dm bili-danmaku-x-center bili-danmaku-x-show";
        }, text);
    await send("空降 01:15");
    const panel = page.locator(".bsb-danmaku-match");
    const mark = page.locator('#previewbar [sponsorblock-category="danmaku"]');
    await expect(panel).toContainText("空降 01:15");
    await expect(mark).toHaveCount(1);
    expect(await getMockVideoTime(page)).toBeCloseTo(15);
    await panel.locator("button[title]").click();
    await expect(mark).toHaveCount(0);
    await page.locator(".bili-danmaku-x-dm").evaluate((el) => el.classList.remove("bili-danmaku-x-show"));
    await send("空降 01:15");
    await send("空降 01:20");
    await expect(panel).toContainText("空降 01:20");
    await expect(mark).toHaveCount(1);
    expect(JSON.stringify((await readLocalStorage(extensionServiceWorker, "unsubmittedSegments")) ?? {})).toBe("{}");
    const edit = panel.locator("button").nth(2);
    await edit.click();
    await expect(panel).toContainText("1:20.000");
    expect((await readLocalStorage(extensionServiceWorker, "unsubmittedSegments")) ?? {}).toEqual({});
    await edit.click();
    await expect
        .poll(async () => JSON.stringify(await readLocalStorage(extensionServiceWorker, "unsubmittedSegments")))
        .toContain("chooseACategory");
    expect(JSON.stringify(await readLocalStorage(extensionServiceWorker, "unsubmittedSegments"))).not.toContain("空降");
});

test("hover, Shift click and keyboard navigation use marked intervals", async ({
    extensionPage: page,
    extensionContext,
    sendContentMessage,
}) => {
    await routeMockBilibiliVideoPage(page, { paused: true });
    await routeMockSponsorSegments(
        extensionContext,
        defaultMockBvid,
        [25, 65].map((start, i) => ({
            segment: [start, start + 10] as [number, number],
            actionType: "skip" as const,
            category: "sponsor",
            cid: defaultMockCid,
            UUID: String(i + 1).repeat(64),
            videoDuration: 120,
        })),
    );
    await page.goto(`https://www.bilibili.com/video/${defaultMockBvid}/`);
    await page.locator(".bpx-player-progress").evaluate((el) => {
        el.classList.add("bpx-player-progress-wrap");
        el.insertAdjacentHTML(
            "afterend",
            '<div class="bpx-player-progress-popup"><div class="bpx-player-progress-preview"></div></div>',
        );
    });
    await waitForBilibiliContentScript(page, sendContentMessage);
    await sendContentMessage({ message: "refreshSegments" });
    await expect(page.locator("#previewbar > li")).toHaveCount(2);
    const bar = page.locator(".bpx-player-progress-wrap");
    const position = { x: (await bar.boundingBox()).width / 4, y: 2 };
    await bar.hover({ position, force: true });
    await expect(page.locator(".sponsorTooltipTime")).toContainText("0:25");
    await bar.click({ position, modifiers: ["Shift"], force: true });
    await expect.poll(() => getMockVideoTime(page)).toBeCloseTo(35);
    await page.keyboard.press("Alt+]");
    await expect.poll(() => getMockVideoTime(page)).toBeCloseTo(65);
    await page.keyboard.press("Alt+[");
    await expect.poll(() => getMockVideoTime(page)).toBeCloseTo(25);
});
