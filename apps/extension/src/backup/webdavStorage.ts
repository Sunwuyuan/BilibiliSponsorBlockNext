import { normalizeWebDavSettings, WEBDAV_SETTINGS_STORAGE_KEY, WebDavSettings } from "./webdav";

/** WebDAV connection settings live only in chrome.storage.local (never synced or exported). */
export function loadWebDavSettings(): Promise<WebDavSettings | null> {
    return new Promise((resolve) => {
        chrome.storage.local.get(WEBDAV_SETTINGS_STORAGE_KEY, (items) => {
            resolve(normalizeWebDavSettings(items?.[WEBDAV_SETTINGS_STORAGE_KEY]));
        });
    });
}

export function saveWebDavSettings(settings: WebDavSettings | null): Promise<void> {
    return new Promise((resolve, reject) => {
        const done = () =>
            chrome.runtime?.lastError ? reject(new Error(chrome.runtime.lastError.message)) : resolve();
        if (settings) chrome.storage.local.set({ [WEBDAV_SETTINGS_STORAGE_KEY]: settings }, done);
        else chrome.storage.local.remove(WEBDAV_SETTINGS_STORAGE_KEY, done);
    });
}
