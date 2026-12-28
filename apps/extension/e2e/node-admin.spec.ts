import { createPublicKey, verify } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "./fixtures/extension";

const site = resolve(__dirname, "../../site/dist");
const origin = "https://bsb.wuyuan.dev";

test("node admin signs each refresh and policy change with the extension and clears the dashboard on logout", async ({
    extensionPage: page,
    extensionContext: context,
    extensionId,
}) => {
    test.skip(!existsSync(resolve(site, "index.html")), "Build the website with npm run build:site first");
    const nonces = new Set<string>();
    let writes = 0;
    let rejected = false;
    let adminKey = "";
    await context.route(`${origin}/**`, async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.pathname === "/admin/") return route.fulfill({ path: resolve(site, "index.html") });
        if (/^\/assets\/[\w.-]+$/.test(url.pathname))
            return route.fulfill({ path: resolve(site, url.pathname.slice(1)) });
        if (!url.pathname.startsWith("/api/federation/admin")) return route.fallback();
        const headers = request.headers();
        expect(headers.authorization).toBeUndefined();
        const { key, nonce, time, sig } = JSON.parse(Buffer.from(headers["x-bsb-auth"], "base64url").toString());
        const body = request.postDataJSON() || {};
        if (request.method() === "POST") {
            expect(url.pathname).toBe("/api/federation/admin/peers");
            expect(body).toEqual({ mode: "normal", url: "https://peer.example.org" });
            writes++;
        }
        // The proof binds the full request URI, including dashboard filters and pagination.
        const data = { body, key, method: request.method(), nonce, origin, path: url.pathname + url.search, time };
        const payload = JSON.stringify(data, [
            "body",
            "key",
            "method",
            "mode",
            "nonce",
            "origin",
            "path",
            "time",
            "url",
        ]);
        const pub = createPublicKey({
            key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(key, "hex").toString("base64url") },
            format: "jwk",
        });
        expect(verify(null, Buffer.from("bsb-federation/1/request\0" + payload), pub, Buffer.from(sig, "hex"))).toBe(
            true,
        );
        expect(nonces.has(nonce)).toBe(false);
        nonces.add(nonce);
        adminKey ||= key;
        expect(key).toBe(adminKey);
        if (!rejected) {
            rejected = true;
            return route.fulfill({ status: 403, json: { error: "admin_signature_required" } });
        }
        const paging = { page: 1, pages: 1, total: 0 };
        return route.fulfill({
            json: {
                self: origin,
                peers: [],
                blocked: [],
                rules: [],
                pagination: { peers: paging, rules: paging, blocked: paging },
            },
        });
    });
    await page.goto(origin + "/admin/");
    await expect(page.locator('input[type="password"]')).toHaveCount(0);
    const login = page.getByRole("button", { name: "使用扩展签名登录" });
    await login.click();
    await expect(page.getByText(/管理员签名验证失败/)).toBeVisible();
    await login.click();
    const panel = page.getByText("联邦节点列表");
    await expect(panel).toBeVisible();
    await expect.poll(() => nonces.size, { timeout: 9500 }).toBeGreaterThanOrEqual(3);
    await page.getByRole("button", { name: "配置节点策略" }).click();
    await page.locator("#admin-peer").fill("https://peer.example.org");
    await page.getByRole("button", { name: "保存策略" }).click();
    await expect.poll(() => writes).toBe(1);
    await page.getByRole("button", { name: "退出", exact: true }).click();
    await expect(panel).toHaveCount(0);
    await expect(login).toBeVisible();
    await page.goto(`chrome-extension://${extensionId}/popup.html`);
    await expect(page.locator('#sbFooter a[href="https://bsb.wuyuan.dev/servers/"]')).toHaveCount(1);
});
