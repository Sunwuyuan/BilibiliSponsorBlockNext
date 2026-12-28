import { expect, test } from "./fixtures/extension";
import { readLocalStorage, readSyncStorage } from "./support/extensionStorage";
import { createHash, randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { existsSync } from "node:fs";

const site = resolve(__dirname, "../../site/dist");
const origin = "https://bsb.wuyuan.dev";
test("web account import requires approval and keeps votes private across reload and logout", async ({
    extensionPage: page,
    extensionContext: context,
    extensionServiceWorker: worker,
}) => {
    test.skip(
        !existsSync(resolve(site, "index.html")),
        "Build the website with npm run build:site to exercise the extension bridge",
    );
    const seed = randomBytes(32).toString("hex");
    let voted = true;
    let leaked = false;
    const signingKeys = new Set<string>();
    await context.route(`${origin}/**`, async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.pathname === "/me/") return route.fulfill({ path: resolve(site, "index.html") });
        if (/^\/assets\/[\w.-]+$/.test(url.pathname))
            return route.fulfill({ path: resolve(site, url.pathname.slice(1)) });
        leaked ||= JSON.stringify([request.headers(), request.url(), request.postData()]).includes(seed);
        if (!request.headers()["x-bsb-auth"]) return route.fallback();
        const { key } = JSON.parse(Buffer.from(request.headers()["x-bsb-auth"], "base64url").toString());
        const user = createHash("sha256")
            .update("BSB/decentration/account/v1\0" + key)
            .digest("hex");
        if (url.pathname === "/api/federation/auth") return route.fulfill({ json: { user, key } });
        if (url.pathname === "/api/voteOnSponsorTime") {
            expect(request.postDataJSON()).toEqual({ UUID: "test-segment", type: 20 });
            voted = false;
            return route.fulfill({ status: 200, body: "" });
        }
        if (url.pathname === "/api/myActivity") {
            const votes = url.searchParams.get("kind") === "votes";
            if (votes) signingKeys.add(key);
            return route.fulfill({
                json: {
                    user,
                    more: false,
                    records:
                        (votes && !voted) || (signingKeys.size && !signingKeys.has(key))
                            ? []
                            : [
                                  {
                                      uuid: "test-segment",
                                      video: "BV1JfLg6qEtf",
                                      title: "本周游戏资讯与新作体验",
                                      part: 2,
                                      start: 12,
                                      end: 54,
                                      category: "过场/开场动画",
                                      score: 4,
                                      origin: votes ? undefined : "https://peer.invalid",
                                      at: votes ? 0 : 1798251000000,
                                      choice: 1,
                                  },
                              ],
                },
            });
        }
        return route.fallback();
    });
    await page.addInitScript(() => {
        if (localStorage.getItem("bsb_ext_autoconnect") === null) localStorage.setItem("bsb_ext_autoconnect", "0");
        window.addEventListener("message", (e) => {
            if (e.data?.channel?.startsWith("bsb-"))
                sessionStorage.setItem(
                    "bridgeLog",
                    (sessionStorage.getItem("bridgeLog") || "") + JSON.stringify(e.data),
                );
        });
    });
    await page.goto(origin + "/me/");
    await page.getByRole("button", { name: "登录账户", exact: true }).click();
    await page.getByRole("tab", { name: "私钥登录" }).click();
    await page.locator('input[type="password"]').fill(seed);
    await page.locator('button[type="submit"]').click();
    await expect(page.locator(".mine li")).toContainText("BV1JfLg6qEtf");
    const save = page.getByRole("button", { name: "写入浏览器扩展" });
    const before = await readLocalStorage(worker, "signingAccount");
    page.once("dialog", (d) => d.dismiss());
    await save.click();
    await expect(page.getByText("已取消写入")).toBeVisible();
    expect(await readLocalStorage(worker, "signingAccount")).toEqual(before);
    await page.getByRole("tab", { name: "片段投票" }).click();
    await expect(page.getByText("撤销投票")).toBeVisible();
    page.once("dialog", (d) => d.accept());
    await save.click();
    await expect(page.locator(".mine")).toContainText("已同步浏览器扩展账户");
    const saved = await readLocalStorage<{ key: string }>(worker, "signingAccount");
    await expect
        .poll(async () => {
            const record = await readSyncStorage<{ data: { privateKey: string } }>(
                worker,
                "bsb.accountBackup." + saved.key,
            );
            return record?.data.privateKey === seed;
        })
        .toBe(true);
    expect(signingKeys.has(saved.key)).toBe(true);
    expect(await page.evaluate(() => sessionStorage.getItem("bridgeLog"))).not.toContain(seed);
    expect(await page.evaluate(() => localStorage.getItem("bsb_ext_autoconnect"))).toBe("1");
    await page.reload();
    await expect(page.locator(".mine")).toContainText("已同步浏览器扩展账户");
    await expect(page.locator(".mine li")).toContainText("P2");
    await expect(page.locator(".mine li")).toContainText("https://peer.invalid");
    await expect(page.locator(".mine li")).not.toContainText("跳过");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("tab", { name: "片段投票" }).click();
    await expect(page.locator(".mine li")).toContainText("本周游戏资讯");
    await page.getByText("撤销投票").click();
    await page.getByText("确认撤销").click();
    await expect(page.locator(".mine")).toContainText("还没有你的片段投票记录");
    expect(signingKeys.size).toBe(1);
    expect(leaked).toBe(false);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.getByRole("tab", { name: "片段提交" }).click();
    await expect(page.locator(".mine li")).toContainText("BV1JfLg6qEtf");
    await page.locator(".mine").getByText("切换账户").click();
    await page.getByRole("tab", { name: "私钥登录" }).click();
    await page.locator('input[type="password"]').fill(randomBytes(32).toString("hex"));
    await page.locator('button[type="submit"]').click();
    await expect(page.locator(".mine")).toContainText("还没有你的片段提交记录");
    await expect(page.locator(".mine")).not.toContainText(saved.key);
    expect(await readLocalStorage(worker, "signingAccount")).toEqual(saved);
    await page.locator(".mine").getByText("退出", { exact: true }).click();
    await expect(page.locator(".mine")).toContainText("登录账户");
    await expect(page.locator(".mine")).not.toContainText("BV1JfLg6qEtf");
    await expect(page.locator(".mine")).not.toContainText(saved.key);
});
