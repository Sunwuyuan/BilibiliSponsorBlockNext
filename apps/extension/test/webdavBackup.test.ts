/** @jest-environment jsdom */
import { readFileSync } from "fs";
import { resolve } from "path";

const mockConfigState = {
    syncDefaults: { darkMode: true, userID: null, language: "auto" },
    cachedSyncConfig: { darkMode: false, userID: "secret-id", language: "zh_CN" } as Record<string, unknown>,
    cachedLocalStorage: {
        uploaderSkipRules: [{ uid: "42", seconds: 3 }],
        cloudBackupWebDav: { password: "secret" },
    } as Record<string, unknown>,
    config: {} as Record<string, unknown>,
    local: {} as Record<string, unknown>,
};

jest.mock("../src/config", () => ({
    __esModule: true,
    default: mockConfigState,
}));

import { setupWebDavBackup } from "../src/options/webdavBackup";
import { omitCloudBackupSecrets, WEBDAV_SETTINGS_STORAGE_KEY } from "../src/backup/webdav";
import { createBackupSnapshot } from "../src/backup/snapshot";

const htmlSection = `
<div class="section webdav-backup-section" data-type="webdav-backup">
    <div class="webdav-form">
        <input class="option-text-box webdav-url" type="url" />
        <input class="option-text-box webdav-directory" type="text" />
        <input class="option-text-box webdav-username" type="text" />
        <input class="option-text-box webdav-password" type="password" />
    </div>
    <div class="small-description webdav-insecure-warning hidden"></div>
    <input id="webdavIncludeUserID" class="webdav-include-userid" type="checkbox" />
    <div class="webdav-actions">
        <button type="button" class="option-button webdav-save"></button>
        <button type="button" class="option-button webdav-backup"></button>
        <button type="button" class="option-button webdav-restore"></button>
        <button type="button" class="option-button danger-button webdav-clear"></button>
    </div>
    <div class="webdav-status"></div>
    <select class="webdav-auto-backup">
        <option value="off"></option>
        <option value="onChange"></option>
        <option value="daily"></option>
    </select>
    <div class="webdav-restore-preview hidden">
        <select class="webdav-restore-version"></select>
        <div class="webdav-restore-summary"></div>
        <div class="webdav-restore-userid hidden"></div>
        <button type="button" class="option-button webdav-restore-confirm"></button>
        <button type="button" class="option-button webdav-restore-cancel"></button>
    </div>
</div>
`;

const flush = () => new Promise((resolvePromise) => setTimeout(resolvePromise, 0));

function setupDom(
    options: { initialStorage?: Record<string, unknown>; permissionGranted?: boolean; confirmResult?: boolean } = {},
) {
    document.body.innerHTML = htmlSection;
    const section = document.querySelector<HTMLElement>(".webdav-backup-section")!;
    const localStore: Record<string, unknown> = { ...(options.initialStorage ?? {}) };
    const files: Record<string, string> = {};
    const folders = new Set(["/dav/"]);
    const permissionRequests: Array<{ origins: string[] }> = [];
    const reloadPage = jest.fn();
    const storageListeners: Array<(changes: Record<string, chrome.storage.StorageChange>, area: string) => void> = [];

    mockConfigState.config = { darkMode: false, userID: "original-id", language: "zh_CN" };
    mockConfigState.local = { uploaderSkipRules: [] };
    mockConfigState.cachedSyncConfig = { darkMode: false, userID: "secret-id", language: "zh_CN" };
    mockConfigState.cachedLocalStorage = { uploaderSkipRules: [{ uid: "42", seconds: 3 }] };

    global.confirm = jest.fn(() => options.confirmResult ?? true);
    global.fetch = jest.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const method = init.method ?? "GET";
        const path = new URL(String(input)).pathname;
        const okResp = (status: number, text = "") =>
            ({ ok: status >= 200 && status < 300, status, text: async () => text }) as unknown as Response;
        if (method === "PROPFIND") {
            if (!folders.has(path)) return okResp(404);
            if ((init.headers as Record<string, string>)?.Depth === "0")
                return okResp(207, "<multistatus xmlns='DAV:'/>");
            const items = Object.keys(files)
                .filter((f) => f.startsWith(path))
                .map((f) => `<d:response><d:href>${f}</d:href></d:response>`)
                .join("");
            return okResp(
                207,
                `<d:multistatus xmlns:d="DAV:"><d:response><d:href>${path}</d:href></d:response>${items}</d:multistatus>`,
            );
        }
        if (method === "MKCOL") {
            folders.add(path);
            return okResp(201);
        }
        if (method === "PUT") {
            files[path] = String(init.body ?? "");
            return okResp(201);
        }
        if (method === "GET") {
            return path in files ? okResp(200, files[path]) : okResp(404);
        }
        if (method === "DELETE") {
            delete files[path];
            return okResp(204);
        }
        return okResp(405);
    }) as unknown as typeof fetch;

    global.chrome = {
        runtime: {
            getManifest: () => ({ version: "0.20.0" }),
        },
        i18n: {
            getMessage: (key: string, subs?: string | string[]) => {
                const list = Array.isArray(subs) ? subs : subs !== undefined ? [subs] : [];
                return list.length ? `${key}:${list.join("|")}` : key;
            },
        },
        permissions: {
            request: (req: { origins: string[] }, cb: (granted: boolean) => void) => {
                permissionRequests.push(req);
                cb(options.permissionGranted ?? true);
            },
        },
        storage: {
            onChanged: {
                addListener: (listener: (typeof storageListeners)[number]) => storageListeners.push(listener),
            },
            local: {
                get: (key: string, cb: (items: Record<string, unknown>) => void) => {
                    cb({ [key]: localStore[key] });
                },
                set: (values: Record<string, unknown>, cb?: () => void) => {
                    Object.assign(localStore, values);
                    cb?.();
                },
                remove: (key: string, cb?: () => void) => {
                    delete localStore[key];
                    cb?.();
                },
            },
        },
    } as unknown as typeof chrome;

    setupWebDavBackup(section, reloadPage);
    return {
        section,
        localStore,
        files,
        folders,
        permissionRequests,
        reloadPage,
        emitLocal: (changes: Record<string, chrome.storage.StorageChange>) =>
            storageListeners.forEach((listener) => listener(changes, "local")),
        versionSelect: section.querySelector<HTMLSelectElement>(".webdav-restore-version")!,
        autoBackupSelect: section.querySelector<HTMLSelectElement>(".webdav-auto-backup")!,
        urlInput: section.querySelector<HTMLInputElement>(".webdav-url")!,
        dirInput: section.querySelector<HTMLInputElement>(".webdav-directory")!,
        userInput: section.querySelector<HTMLInputElement>(".webdav-username")!,
        passInput: section.querySelector<HTMLInputElement>(".webdav-password")!,
        includeUserIDInput: section.querySelector<HTMLInputElement>(".webdav-include-userid")!,
        warning: section.querySelector<HTMLElement>(".webdav-insecure-warning")!,
        saveBtn: section.querySelector<HTMLButtonElement>(".webdav-save")!,
        backupBtn: section.querySelector<HTMLButtonElement>(".webdav-backup")!,
        restoreBtn: section.querySelector<HTMLButtonElement>(".webdav-restore")!,
        clearBtn: section.querySelector<HTMLButtonElement>(".webdav-clear")!,
        status: section.querySelector<HTMLElement>(".webdav-status")!,
        preview: section.querySelector<HTMLElement>(".webdav-restore-preview")!,
        previewText: section.querySelector<HTMLElement>(".webdav-restore-summary")!,
        previewUserID: section.querySelector<HTMLElement>(".webdav-restore-userid")!,
        confirmBtn: section.querySelector<HTMLButtonElement>(".webdav-restore-confirm")!,
        cancelBtn: section.querySelector<HTMLButtonElement>(".webdav-restore-cancel")!,
    };
}

describe("WebDAV options UI", () => {
    afterEach(() => {
        jest.useRealTimers();
    });

    test("disables backup/restore/clear until configured and warns on plain http", async () => {
        const ui = setupDom();
        await flush();

        expect(ui.status.textContent).toBe("webdavStatusNotConfigured");
        expect(ui.backupBtn.disabled).toBe(true);
        expect(ui.restoreBtn.disabled).toBe(true);
        expect(ui.clearBtn.disabled).toBe(true);
        expect(ui.saveBtn.disabled).toBe(false);

        ui.urlInput.value = "http://nas.local/dav/";
        ui.urlInput.dispatchEvent(new Event("input"));
        expect(ui.warning.classList.contains("hidden")).toBe(false);

        ui.urlInput.value = "https://dav.example.com/dav/";
        ui.urlInput.dispatchEvent(new Event("input"));
        expect(ui.warning.classList.contains("hidden")).toBe(true);
    });

    test("stops before network call when host permission is denied", async () => {
        const ui = setupDom({ permissionGranted: false });
        await flush();

        ui.urlInput.value = "https://dav.example.com/dav/";
        ui.saveBtn.click();
        await flush();

        expect(ui.permissionRequests).toEqual([{ origins: ["https://dav.example.com/*"] }]);
        expect(global.fetch).not.toHaveBeenCalled();
        expect(ui.status.textContent).toBe("webdavErrorPermission");
        expect(ui.status.dataset.state).toBe("error");
    });

    test("saves connection, locks backup while edited, uploads backup, previews & restores snapshot, and clears", async () => {
        const ui = setupDom();
        await flush();

        ui.urlInput.value = "https://dav.example.com/dav";
        ui.dirInput.value = "BilibiliSponsorBlockNext";
        ui.userInput.value = "alice";
        ui.passInput.value = "app-pass";
        ui.saveBtn.click();
        await flush();

        expect(ui.status.textContent).toBe("webdavStatusConnected");
        expect(ui.status.dataset.state).toBe("success");
        expect(ui.backupBtn.disabled).toBe(false);
        expect(ui.restoreBtn.disabled).toBe(false);
        expect(ui.clearBtn.disabled).toBe(false);
        expect(omitCloudBackupSecrets(ui.localStore)).not.toHaveProperty(WEBDAV_SETTINGS_STORAGE_KEY);

        // Editing connection details disables backup/restore until re-saved.
        ui.dirInput.value = "OtherFolder";
        ui.dirInput.dispatchEvent(new Event("input"));
        expect(ui.backupBtn.disabled).toBe(true);
        expect(ui.restoreBtn.disabled).toBe(true);
        expect(ui.status.textContent).toBe("webdavStatusUnsaved");

        ui.dirInput.value = "BilibiliSponsorBlockNext";
        ui.dirInput.dispatchEvent(new Event("input"));
        expect(ui.backupBtn.disabled).toBe(false);

        // Toggling includeUserID updates saved config immediately and takes effect on backup.
        ui.includeUserIDInput.checked = true;
        ui.includeUserIDInput.dispatchEvent(new Event("change"));
        expect((ui.localStore[WEBDAV_SETTINGS_STORAGE_KEY] as { includeUserID: boolean }).includeUserID).toBe(true);

        ui.backupBtn.click();
        await flush();
        expect(ui.status.dataset.state).toBe("success");
        expect(ui.status.textContent).toContain("webdavStatusBackedUp:");
        expect(ui.files["/dav/BilibiliSponsorBlockNext/latest.json"]).toContain('"userID":"secret-id"');

        // Mutate in-memory config, then preview + cancel first, then preview + confirm restore.
        mockConfigState.config.darkMode = true;
        mockConfigState.config.userID = "original-id";

        ui.restoreBtn.click();
        await flush();
        expect(ui.preview.classList.contains("hidden")).toBe(false);
        expect(ui.previewUserID.classList.contains("hidden")).toBe(false);
        expect(ui.previewText.textContent).toContain("webdavRestoreSummary:");

        ui.cancelBtn.click();
        expect(ui.preview.classList.contains("hidden")).toBe(true);
        expect(mockConfigState.config.darkMode).toBe(true);

        ui.restoreBtn.click();
        await flush();
        jest.useFakeTimers();
        ui.confirmBtn.click();
        expect(mockConfigState.config.darkMode).toBe(false);
        expect(mockConfigState.config.userID).toBe("secret-id");
        expect(mockConfigState.local.uploaderSkipRules).toEqual([{ uid: "42", seconds: 3 }]);
        jest.advanceTimersByTime(500);
        expect(ui.reloadPage).toHaveBeenCalledTimes(1);
        jest.useRealTimers();

        // Clear credentials.
        ui.clearBtn.click();
        await flush();
        expect(ui.localStore[WEBDAV_SETTINGS_STORAGE_KEY]).toBeUndefined();
        expect(ui.urlInput.value).toBe("");
        expect(ui.backupBtn.disabled).toBe(true);
    });
});

describe("WebDAV history restore and auto backup", () => {
    const snapshotJson = (darkMode: boolean, createdAt: string) =>
        JSON.stringify(
            createBackupSnapshot(
                { darkMode },
                {},
                { includeUserID: false, extensionVersion: "0.20.0", now: new Date(createdAt) },
            ),
        );

    async function configured() {
        const ui = setupDom();
        await flush();
        ui.urlInput.value = "https://dav.example.com/dav";
        ui.dirInput.value = "BilibiliSponsorBlockNext";
        ui.userInput.value = "alice";
        ui.passInput.value = "app-pass";
        ui.saveBtn.click();
        await flush();
        return ui;
    }

    test("lists history copies and restores the selected one", async () => {
        const ui = await configured();
        ui.files["/dav/BilibiliSponsorBlockNext/latest.json"] = snapshotJson(false, "2026-12-09T14:30:05Z");
        ui.files["/dav/BilibiliSponsorBlockNext/bsb-next-20261209-143005.json"] = snapshotJson(
            false,
            "2026-12-09T14:30:05Z",
        );
        ui.files["/dav/BilibiliSponsorBlockNext/bsb-next-20261201-000000.json"] = snapshotJson(
            true,
            "2026-12-01T00:00:00Z",
        );

        ui.restoreBtn.click();
        await flush();
        expect(Array.from(ui.versionSelect.options, (option) => option.value)).toEqual([
            "latest.json",
            "bsb-next-20261209-143005.json",
            "bsb-next-20261201-000000.json",
        ]);
        expect(ui.versionSelect.options[0].textContent).toBe("webdavVersionLatest");
        const latestSummary = ui.previewText.textContent;

        ui.versionSelect.value = "bsb-next-20261201-000000.json";
        ui.versionSelect.dispatchEvent(new Event("change"));
        await flush();
        expect(ui.previewText.textContent).not.toBe(latestSummary);
        expect(ui.preview.classList.contains("hidden")).toBe(false);

        jest.useFakeTimers();
        ui.confirmBtn.click();
        expect(mockConfigState.config.darkMode).toBe(true);
        jest.useRealTimers();
    });

    test("falls back to latest.json when the server refuses to list the folder", async () => {
        const ui = await configured();
        ui.files["/dav/BilibiliSponsorBlockNext/latest.json"] = snapshotJson(true, "2026-12-09T14:30:05Z");
        ui.folders.delete("/dav/BilibiliSponsorBlockNext/");
        ui.restoreBtn.click();
        await flush();
        expect(Array.from(ui.versionSelect.options, (option) => option.value)).toEqual(["latest.json"]);
        expect(ui.preview.classList.contains("hidden")).toBe(false);
    });

    test("stores the auto backup mode and shows background failures", async () => {
        const ui = await configured();
        expect(ui.autoBackupSelect.disabled).toBe(false);
        ui.autoBackupSelect.value = "daily";
        ui.autoBackupSelect.dispatchEvent(new Event("change"));
        await flush();
        expect(ui.localStore[WEBDAV_SETTINGS_STORAGE_KEY]).toMatchObject({ autoBackup: "daily" });

        const failed = {
            ...(ui.localStore[WEBDAV_SETTINGS_STORAGE_KEY] as object),
            lastAutoBackupError: { time: "2026-12-09T00:00:00Z", message: "webdavErrorAuth" },
        };
        ui.localStore[WEBDAV_SETTINGS_STORAGE_KEY] = failed;
        ui.emitLocal({ [WEBDAV_SETTINGS_STORAGE_KEY]: { newValue: failed } });
        await flush();
        expect(ui.status.dataset.state).toBe("error");
        expect(ui.status.textContent).toContain("webdavAutoBackupFailed:");
        expect(ui.status.textContent).toContain("webdavErrorAuth");

        // Turning it off clears the stale failure.
        ui.autoBackupSelect.value = "off";
        ui.autoBackupSelect.dispatchEvent(new Event("change"));
        await flush();
        expect(
            (ui.localStore[WEBDAV_SETTINGS_STORAGE_KEY] as { lastAutoBackupError?: unknown }).lastAutoBackupError,
        ).toBeUndefined();
        expect(ui.status.textContent).not.toContain("webdavAutoBackupFailed");
    });

    test("auto backup cannot be changed before a connection is saved", async () => {
        const ui = setupDom();
        await flush();
        expect(ui.autoBackupSelect.disabled).toBe(true);
    });
});

describe("WebDAV locale completeness", () => {
    const html = readFileSync(resolve("public/options/options.html"), "utf8");
    const sources = ["src/options/webdavBackup.ts", "src/backup/webdavMessages.ts", "src/backup/webdavAutoBackup.ts"]
        .map((file) => readFileSync(resolve(file), "utf8"))
        .join("\n");
    const keys = new Set<string>([
        ...Array.from(html.matchAll(/__MSG_(webdav\w+)__/g), (m) => m[1]),
        ...Array.from(sources.matchAll(/(?:msg|getMessage)\("(webdav\w+)"/g), (m) => m[1]),
    ]);

    test("finds the keys it checks", () => {
        expect(keys).toEqual(expect.objectContaining({ size: expect.any(Number) }));
        for (const key of ["webdavErrorAuth", "webdavErrorPermission", "webdavAutoBackupFailed", "webdavVersionLatest"])
            expect(keys.has(key)).toBe(true);
    });

    test.each(["en", "zh_CN", "zh_TW"])("locale %s includes every WebDAV key", (locale) => {
        const catalog = JSON.parse(readFileSync(resolve(`public/_locales/${locale}/messages.json`), "utf8")) as Record<
            string,
            { message: string }
        >;
        for (const key of keys) {
            expect(catalog[key]?.message).toBeTruthy();
        }
    });
});
