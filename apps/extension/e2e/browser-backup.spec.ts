import { createHash, generateKeyPairSync } from "node:crypto";
import { expect, test } from "./fixtures/extension";
import { readLocalStorage, readSyncStorage, writeSyncStorage } from "./support/extensionStorage";

test("browser account backup restores without a password and can be locked and unlocked", async ({
    extensionPage: page,
    extensionId,
    extensionServiceWorker: worker,
    extensionContext: context,
}) => {
    const jwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
    const key = Buffer.from(jwk.x!, "base64url").toString("hex");
    const seed = Buffer.from(jwk.d!, "base64url").toString("hex");
    const name = "bsb.accountBackup." + key;
    const user = createHash("sha256")
        .update("BSB/decentration/account/v1\0" + key)
        .digest("hex");
    await context.route("**/api/federation/auth", async (route) => {
        const proof = route.request().headers()["x-bsb-auth"];
        if (!proof || JSON.parse(Buffer.from(proof, "base64url").toString()).key !== key) return route.fallback();
        expect(route.request().postData()).toBe("{}");
        return route.fulfill({ json: { key, user } });
    });
    await writeSyncStorage(worker, { [name]: { key, created: Date.now(), data: { privateKey: seed, userID: "" } } });
    await page.goto(`chrome-extension://${extensionId}/options/options.html#import`);
    const accounts = page.locator("#browserAccounts");
    const enabled = page.locator("#browserBackupEnabled");
    const password = page.locator("#browserPassword");
    await expect(enabled).toBeChecked();
    await expect(password).toBeHidden();
    await accounts.selectOption(key);
    page.on("dialog", (dialog) => dialog.accept());
    const settings = page.locator('[data-sync="*"]:not([data-sync-type="local"])');
    await settings.locator(".trigger-button").click();
    expect(await settings.locator("textarea").inputValue()).not.toContain(seed);
    const restore = page.locator("#browserRestore");
    await Promise.all([page.waitForEvent("load"), restore.click()]);
    await expect.poll(() => readLocalStorage(worker, "signingAccount")).toMatchObject({ key, user });
    await accounts.selectOption(key);
    await page.locator("#browserDelete").click();
    await expect(enabled).not.toBeChecked();
    await expect.poll(() => readSyncStorage(worker, name)).toBeUndefined();
    await page.locator('label[for="browserBackupEnabled"]').click();
    await expect.poll(() => readSyncStorage(worker, name)).toMatchObject({ key, data: { privateKey: seed } });
    await page.locator(".browser-backup-section summary").click();
    await page.locator("#browserNew").fill("demo-password");
    await page.locator("#browserRepeat").fill("demo-password");
    await page.locator("#browserProtect").click();
    await expect(password).toBeVisible();
    const encrypted = await readSyncStorage(worker, name);
    expect(JSON.stringify(encrypted)).not.toContain(seed);
    await accounts.selectOption(key);
    await password.fill("incorrect");
    await restore.click();
    await expect(page.locator("#browserStatus")).toHaveAttribute("data-state", "error");
    expect(await readSyncStorage(worker, name)).toEqual(encrypted);
    await password.fill("demo-password");
    await Promise.all([page.waitForEvent("load"), restore.click()]);
    await expect(password).toBeVisible();
    await page.locator(".browser-backup-section summary").click();
    await password.fill("demo-password");
    await page.locator("#browserUnprotect").click();
    await expect(password).toBeHidden();
    await expect.poll(() => readSyncStorage(worker, name)).toMatchObject({ key, data: { privateKey: seed } });
});
