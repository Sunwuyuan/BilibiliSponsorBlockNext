import Config from "../config";
import {
    applyBackupSnapshot,
    backupSettings,
    BackupSnapshot,
    createBackupSnapshot,
    parseBackupSnapshot,
    summarizeBackupSnapshot,
} from "../backup/snapshot";
import {
    getWebDavPermissionOrigin,
    isInsecureWebDavUrl,
    listWebDavBackupVersions,
    WEBDAV_AUTO_BACKUP_MODES,
    WEBDAV_DEFAULT_DIRECTORY,
    WEBDAV_LATEST_FILE,
    WEBDAV_SETTINGS_STORAGE_KEY,
    WebDavAutoBackupMode,
    WebDavBackupVersion,
    WebDavClient,
    WebDavSettings,
} from "../backup/webdav";
import { describeWebDavError as describeError } from "../backup/webdavMessages";
import { loadWebDavSettings as loadSettings, saveWebDavSettings as saveSettings } from "../backup/webdavStorage";

const msg = (key: string, substitutions?: string | string[]) => chrome.i18n.getMessage(key, substitutions);

/** Must run first inside the click handler so Firefox still sees the user gesture. */
function requestOrigin(url: string): Promise<boolean> {
    const origin = getWebDavPermissionOrigin(url);
    if (!chrome.permissions?.request) return Promise.resolve(false);
    return new Promise((resolve) => {
        chrome.permissions.request({ origins: [origin] }, (granted) => {
            resolve(Boolean(granted) && !chrome.runtime?.lastError);
        });
    });
}

function formatTime(iso: string | undefined): string {
    if (!iso) return "";
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

function setButtonDisabled(button: HTMLElement, disabled: boolean): void {
    button.classList.toggle("disabled", disabled);
    if (button instanceof HTMLButtonElement) button.disabled = disabled;
}

export function setupWebDavBackup(element: HTMLElement, reloadPage: () => void = () => window.location.reload()): void {
    const urlInput = element.querySelector<HTMLInputElement>(".webdav-url");
    const usernameInput = element.querySelector<HTMLInputElement>(".webdav-username");
    const passwordInput = element.querySelector<HTMLInputElement>(".webdav-password");
    const directoryInput = element.querySelector<HTMLInputElement>(".webdav-directory");
    const includeUserIDInput = element.querySelector<HTMLInputElement>(".webdav-include-userid");
    const insecureWarning = element.querySelector<HTMLElement>(".webdav-insecure-warning");
    const saveButton = element.querySelector<HTMLElement>(".webdav-save");
    const backupButton = element.querySelector<HTMLElement>(".webdav-backup");
    const restoreButton = element.querySelector<HTMLElement>(".webdav-restore");
    const clearButton = element.querySelector<HTMLElement>(".webdav-clear");
    const status = element.querySelector<HTMLElement>(".webdav-status");
    const preview = element.querySelector<HTMLElement>(".webdav-restore-preview");
    const previewText = element.querySelector<HTMLElement>(".webdav-restore-summary");
    const previewUserID = element.querySelector<HTMLElement>(".webdav-restore-userid");
    const confirmButton = element.querySelector<HTMLElement>(".webdav-restore-confirm");
    const cancelButton = element.querySelector<HTMLElement>(".webdav-restore-cancel");
    const versionSelect = element.querySelector<HTMLSelectElement>(".webdav-restore-version");
    const autoBackupSelect = element.querySelector<HTMLSelectElement>(".webdav-auto-backup");

    let saved: WebDavSettings | null = null;
    let pendingRestore: BackupSnapshot | null = null;
    let busy = false;

    const setStatus = (text: string, kind: "info" | "success" | "error" = "info") => {
        status.textContent = text;
        status.dataset.state = kind;
    };

    const readForm = (): WebDavSettings => ({
        url: urlInput.value.trim(),
        username: usernameInput.value,
        password: passwordInput.value,
        directory: directoryInput.value.trim() || WEBDAV_DEFAULT_DIRECTORY,
        includeUserID: includeUserIDInput.checked,
        lastBackupAt: saved?.url === urlInput.value.trim() ? saved?.lastBackupAt : undefined,
        autoBackup: readAutoBackupMode(),
    });

    function readAutoBackupMode(): WebDavAutoBackupMode {
        const value = autoBackupSelect?.value as WebDavAutoBackupMode;
        return WEBDAV_AUTO_BACKUP_MODES.includes(value) ? value : "off";
    }

    const hasUnsavedConnectionChanges = (): boolean => {
        if (!saved) return false;
        const current = readForm();
        return (
            current.url !== saved.url ||
            current.username !== saved.username ||
            current.password !== saved.password ||
            current.directory !== saved.directory
        );
    };

    const showIdleStatus = () => {
        if (!saved) setStatus(msg("webdavStatusNotConfigured"));
        else if (hasUnsavedConnectionChanges()) setStatus(msg("webdavStatusUnsaved"));
        else if (saved.autoBackup !== "off" && saved.lastAutoBackupError) {
            setStatus(
                msg("webdavAutoBackupFailed", [
                    formatTime(saved.lastAutoBackupError.time),
                    saved.lastAutoBackupError.message,
                ]),
                "error",
            );
        } else if (saved.lastBackupAt) setStatus(msg("webdavStatusLastBackup", formatTime(saved.lastBackupAt)));
        else setStatus(msg("webdavStatusConfigured"));
    };

    const syncButtons = () => {
        const dirty = hasUnsavedConnectionChanges();
        setButtonDisabled(backupButton, !saved || busy || dirty);
        setButtonDisabled(restoreButton, !saved || busy || dirty);
        setButtonDisabled(clearButton, !saved || busy);
        setButtonDisabled(saveButton, busy);
        if (autoBackupSelect) autoBackupSelect.disabled = !saved || busy || dirty;
        if (versionSelect) versionSelect.disabled = busy;
        for (const field of [urlInput, usernameInput, passwordInput, directoryInput, includeUserIDInput])
            field.disabled = busy;
    };

    const updateInsecureWarning = () =>
        insecureWarning.classList.toggle("hidden", !isInsecureWebDavUrl(urlInput.value));

    const fillForm = (settings: WebDavSettings | null) => {
        urlInput.value = settings?.url ?? "";
        usernameInput.value = settings?.username ?? "";
        passwordInput.value = settings?.password ?? "";
        directoryInput.value = settings?.directory ?? WEBDAV_DEFAULT_DIRECTORY;
        includeUserIDInput.checked = settings?.includeUserID ?? false;
        if (autoBackupSelect) autoBackupSelect.value = settings?.autoBackup ?? "off";
        updateInsecureWarning();
    };

    const hidePreview = () => {
        pendingRestore = null;
        preview.classList.add("hidden");
    };

    /** Runs an action with the permission prompt first, then reports errors in the status line. */
    const run = async (
        settings: WebDavSettings,
        pendingText: string,
        action: (client: WebDavClient) => Promise<void>,
    ) => {
        if (busy) return;
        busy = true;
        syncButtons();
        try {
            if (!(await requestOrigin(settings.url))) {
                setStatus(msg("webdavErrorPermission"), "error");
                return;
            }
            setStatus(pendingText);
            await action(new WebDavClient(settings));
        } catch (error) {
            setStatus(describeError(error), "error");
        } finally {
            busy = false;
            syncButtons();
        }
    };

    saveButton.addEventListener("click", () => {
        const settings = readForm();
        hidePreview();
        void run(settings, msg("webdavStatusTesting"), async (client) => {
            await client.ensureDirectory();
            await saveSettings(settings);
            saved = settings;
            setStatus(msg("webdavStatusConnected"), "success");
        });
    });

    backupButton.addEventListener("click", () => {
        if (!saved || hasUnsavedConnectionChanges()) return;
        const settings: WebDavSettings = { ...saved, includeUserID: includeUserIDInput.checked };
        hidePreview();
        void run(settings, msg("webdavStatusBackingUp"), async (client) => {
            const snapshot = createBackupSnapshot(
                backupSettings(Config.syncDefaults, Config.cachedSyncConfig),
                Config.cachedLocalStorage as unknown as Record<string, unknown>,
                {
                    includeUserID: settings.includeUserID,
                    extensionVersion: chrome.runtime.getManifest().version,
                },
            );
            await client.backup(JSON.stringify(snapshot));
            saved = { ...settings, lastBackupAt: snapshot.createdAt };
            await saveSettings(saved);
            setStatus(msg("webdavStatusBackedUp", formatTime(snapshot.createdAt)), "success");
        });
    });

    const versionLabel = (version: WebDavBackupVersion) =>
        version.latest ? msg("webdavVersionLatest") : formatTime(version.date?.toISOString() ?? version.name);

    const previewVersion = async (client: WebDavClient, name: string) => {
        const snapshot = parseBackupSnapshot(await client.get(name));
        const summary = summarizeBackupSnapshot(snapshot);
        pendingRestore = snapshot;
        previewText.textContent = msg("webdavRestoreSummary", [
            formatTime(summary.createdAt) || "?",
            summary.extensionVersion || "?",
            String(summary.syncKeyCount),
            String(summary.localKeys.length),
        ]);
        previewUserID.classList.toggle("hidden", !summary.includesUserID);
        preview.classList.remove("hidden");
        showIdleStatus();
    };

    restoreButton.addEventListener("click", () => {
        if (!saved || hasUnsavedConnectionChanges()) return;
        hidePreview();
        void run(saved, msg("webdavStatusRestoring"), async (client) => {
            // Listing is best effort: some servers restrict PROPFIND, but latest.json can still be read.
            const versions = await client.list().then(listWebDavBackupVersions, () => [] as WebDavBackupVersion[]);
            if (!versions.length) versions.push({ name: WEBDAV_LATEST_FILE, date: null, latest: true });
            if (versionSelect) {
                versionSelect.replaceChildren(
                    ...versions.map((version) => new Option(versionLabel(version), version.name)),
                );
                versionSelect.value = versions[0].name;
            }
            await previewVersion(client, versions[0].name);
        });
    });

    versionSelect?.addEventListener("change", () => {
        if (!saved || hasUnsavedConnectionChanges() || !versionSelect.value) return;
        const name = versionSelect.value;
        pendingRestore = null;
        void run(saved, msg("webdavStatusRestoring"), (client) => previewVersion(client, name));
    });

    confirmButton.addEventListener("click", () => {
        if (!pendingRestore) return;
        applyBackupSnapshot(
            pendingRestore,
            {
                config: Config.config as unknown as Record<string, unknown>,
                local: Config.local as unknown as Record<string, unknown>,
            },
            Object.keys(Config.syncDefaults),
        );
        hidePreview();
        setStatus(msg("webdavRestored"), "success");
        // Same as the JSON import: reload once the debounced storage writes have been issued.
        setTimeout(reloadPage, 500);
    });

    cancelButton.addEventListener("click", hidePreview);

    clearButton.addEventListener("click", () => {
        if (busy || !saved || !confirm(msg("webdavClearConfirm"))) return;
        void saveSettings(null).then(() => {
            saved = null;
            fillForm(null);
            hidePreview();
            syncButtons();
            showIdleStatus();
        });
    });

    const onConnectionFieldInput = () => {
        updateInsecureWarning();
        hidePreview();
        syncButtons();
        if (saved && !busy) showIdleStatus();
    };

    urlInput.addEventListener("input", onConnectionFieldInput);
    usernameInput.addEventListener("input", onConnectionFieldInput);
    passwordInput.addEventListener("input", onConnectionFieldInput);
    directoryInput.addEventListener("input", onConnectionFieldInput);
    includeUserIDInput.addEventListener("change", () => {
        if (!saved) return;
        saved = { ...saved, includeUserID: includeUserIDInput.checked };
        void saveSettings(saved);
    });

    autoBackupSelect?.addEventListener("change", () => {
        if (!saved || busy || hasUnsavedConnectionChanges()) return;
        saved = { ...saved, autoBackup: readAutoBackupMode(), lastAutoBackupError: undefined };
        void saveSettings(saved).then(showIdleStatus);
    });

    // The background worker records auto-backup results in the same storage entry.
    chrome.storage.onChanged?.addListener((changes, area) => {
        if (area !== "local" || !(WEBDAV_SETTINGS_STORAGE_KEY in changes) || busy || !saved) return;
        void loadSettings().then((settings) => {
            if (!settings || !saved || settings.url !== saved.url || busy) return;
            saved = {
                ...saved,
                lastBackupAt: settings.lastBackupAt,
                lastAutoBackupError: settings.lastAutoBackupError,
            };
            if (!hasUnsavedConnectionChanges() && !pendingRestore) showIdleStatus();
        });
    });

    void loadSettings().then((settings) => {
        saved = settings;
        fillForm(settings);
        syncButtons();
        showIdleStatus();
    });
}
