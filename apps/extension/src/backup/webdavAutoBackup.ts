import { chromeP } from "../utils/browserApi";
import { ACCOUNT_BACKUP_PREFIX } from "./browserKeys";
import { BACKUP_LOCAL_KEYS, createBackupSnapshot } from "./snapshot";
import { getWebDavPermissionOrigin, WEBDAV_SETTINGS_STORAGE_KEY, WebDavClient, WebDavSettings } from "./webdav";
import { describeWebDavError } from "./webdavMessages";
import { loadWebDavSettings, saveWebDavSettings } from "./webdavStorage";

/** Periodic check for the daily mode. */
export const WEBDAV_DAILY_ALARM = "webdavAutoBackupDaily";
/** One-shot, re-armed on every settings change, so bursts of edits produce one backup. */
export const WEBDAV_CHANGE_ALARM = "webdavAutoBackupChange";
export const WEBDAV_DAILY_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DAILY_CHECK_MINUTES = 60;
export const WEBDAV_CHANGE_DELAY_MINUTES = 5;

/** Counters and server-derived state change during normal browsing; they alone never trigger a backup. */
const IGNORED_SYNC_KEYS = new Set([
    "isVip",
    "minutesSaved",
    "skipCount",
    "sponsorTimesContributed",
    "submissionCountSinceCategories",
]);

export function isDailyBackupDue(settings: Pick<WebDavSettings, "lastBackupAt">, now: number): boolean {
    const last = settings.lastBackupAt ? Date.parse(settings.lastBackupAt) : NaN;
    return Number.isNaN(last) || now - last >= WEBDAV_DAILY_INTERVAL_MS || last > now;
}

export function shouldBackupAfterSyncChange(changedKeys: readonly string[]): boolean {
    return changedKeys.some((key) => !key.startsWith(ACCOUNT_BACKUP_PREFIX) && !IGNORED_SYNC_KEYS.has(key));
}

export interface AutoBackupSource {
    ready: Promise<void>;
    sync: () => Record<string, unknown>;
    local: () => Record<string, unknown>;
}

function hasOriginPermission(url: string): Promise<boolean> {
    if (!chrome.permissions?.contains) return Promise.resolve(true);
    return new Promise((resolve) => {
        chrome.permissions.contains({ origins: [getWebDavPermissionOrigin(url)] }, (granted) => {
            resolve(Boolean(granted) && !chrome.runtime?.lastError);
        });
    });
}

/** Merge into the latest stored settings, unless the user switched servers meanwhile. */
async function updateSettings(url: string, patch: Partial<WebDavSettings>): Promise<void> {
    const current = await loadWebDavSettings();
    if (!current || current.url !== url) return;
    await saveWebDavSettings({ ...current, ...patch });
}

let inFlight: Promise<void> | null = null;

/** Upload one snapshot with the stored settings and record the outcome for the options page. */
export function runWebDavAutoBackup(
    source: AutoBackupSource,
    fetchImpl?: ConstructorParameters<typeof WebDavClient>[1],
): Promise<void> {
    inFlight ??= (async () => {
        const settings = await loadWebDavSettings();
        if (!settings || settings.autoBackup === "off" || !settings.autoBackup) return;
        try {
            if (!(await hasOriginPermission(settings.url)))
                throw new Error(chrome.i18n.getMessage("webdavErrorPermission"));
            await source.ready;
            const snapshot = createBackupSnapshot(source.sync(), source.local(), {
                includeUserID: settings.includeUserID,
                extensionVersion: chrome.runtime.getManifest().version,
            });
            await new WebDavClient(settings, fetchImpl).backup(JSON.stringify(snapshot));
            await updateSettings(settings.url, { lastBackupAt: snapshot.createdAt, lastAutoBackupError: undefined });
        } catch (error) {
            console.warn("[BSB] WebDAV auto backup failed", error);
            await updateSettings(settings.url, {
                lastAutoBackupError: { time: new Date().toISOString(), message: describeWebDavError(error) },
            });
        }
    })().finally(() => {
        inFlight = null;
    });
    return inFlight;
}

/** Keep alarms in line with the stored mode. */
async function syncAlarms(): Promise<WebDavSettings | null> {
    const settings = await loadWebDavSettings();
    const mode = settings?.autoBackup ?? "off";
    if (mode === "daily") {
        const existing = await chromeP.alarms.get(WEBDAV_DAILY_ALARM);
        if (!existing)
            await chromeP.alarms.create(WEBDAV_DAILY_ALARM, {
                delayInMinutes: 1,
                periodInMinutes: DAILY_CHECK_MINUTES,
            });
    } else {
        await chromeP.alarms.clear(WEBDAV_DAILY_ALARM);
    }
    if (mode !== "onChange") await chromeP.alarms.clear(WEBDAV_CHANGE_ALARM);
    return settings;
}

/** Background entry point. Does nothing until the user enables auto backup on the options page. */
export function setupWebDavAutoBackup(source: AutoBackupSource): void {
    const warn = (error: unknown) => console.warn("[BSB] WebDAV auto backup scheduling failed", error);

    chrome.alarms.onAlarm.addListener((alarm) => {
        if (alarm.name === WEBDAV_CHANGE_ALARM) {
            void runWebDavAutoBackup(source).catch(warn);
        } else if (alarm.name === WEBDAV_DAILY_ALARM) {
            void loadWebDavSettings()
                .then(async (settings) => {
                    if (settings?.autoBackup === "daily" && isDailyBackupDue(settings, Date.now()))
                        await runWebDavAutoBackup(source);
                })
                .catch(warn);
        }
    });

    chrome.storage.onChanged.addListener((changes, area) => {
        if (area === "local" && WEBDAV_SETTINGS_STORAGE_KEY in changes) {
            const before = changes[WEBDAV_SETTINGS_STORAGE_KEY].oldValue as WebDavSettings | undefined;
            const after = changes[WEBDAV_SETTINGS_STORAGE_KEY].newValue as WebDavSettings | undefined;
            if (before?.autoBackup !== after?.autoBackup) void syncAlarms().catch(warn);
        } else if (
            (area === "sync" && shouldBackupAfterSyncChange(Object.keys(changes))) ||
            (area === "local" && BACKUP_LOCAL_KEYS.some((key) => key in changes && key !== "videoPageCidMap"))
        ) {
            void loadWebDavSettings()
                .then(async (settings) => {
                    if (settings?.autoBackup === "onChange") {
                        await chromeP.alarms.create(WEBDAV_CHANGE_ALARM, {
                            delayInMinutes: WEBDAV_CHANGE_DELAY_MINUTES,
                        });
                    }
                })
                .catch(warn);
        }
    });

    void syncAlarms().catch(warn);
}
