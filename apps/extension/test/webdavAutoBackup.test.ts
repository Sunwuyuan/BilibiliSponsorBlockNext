/** @jest-environment jsdom */
import { WEBDAV_SETTINGS_STORAGE_KEY, WebDavSettings } from "../src/backup/webdav";

type Listener = (changes: Record<string, chrome.storage.StorageChange>, area: string) => void;

const state = {
    local: {} as Record<string, unknown>,
    alarms: new Map<string, chrome.alarms.AlarmCreateInfo>(),
    alarmListeners: [] as Array<(alarm: { name: string }) => void>,
    storageListeners: [] as Listener[],
    permission: true,
    files: {} as Record<string, string>,
    folders: new Set<string>(),
    password: "pass",
};

global.chrome = {
    runtime: { getManifest: () => ({ version: "0.20.0" }) },
    i18n: {
        getMessage: (key: string, subs?: string | string[]) =>
            subs ? `${key}:${([] as string[]).concat(subs).join("|")}` : key,
    },
    permissions: { contains: (_request: unknown, done: (granted: boolean) => void) => done(state.permission) },
    alarms: {
        get: async (name: string) => (state.alarms.has(name) ? { name, ...state.alarms.get(name) } : undefined),
        create: async (name: string, info: chrome.alarms.AlarmCreateInfo) => void state.alarms.set(name, info),
        clear: async (name: string) => state.alarms.delete(name),
        onAlarm: { addListener: (listener: (alarm: { name: string }) => void) => state.alarmListeners.push(listener) },
    },
    storage: {
        onChanged: { addListener: (listener: Listener) => state.storageListeners.push(listener) },
        local: {
            get: (key: string, done: (items: Record<string, unknown>) => void) => done({ [key]: state.local[key] }),
            set: (values: Record<string, unknown>, done?: () => void) => {
                // Mirror chrome.storage: values are stored as JSON.
                const changes = Object.fromEntries(
                    Object.entries(values).map(([key, value]) => [
                        key,
                        { oldValue: state.local[key], newValue: JSON.parse(JSON.stringify(value)) },
                    ]),
                );
                Object.assign(state.local, JSON.parse(JSON.stringify(values)));
                done?.();
                state.storageListeners.forEach((listener) => listener(changes, "local"));
            },
            remove: (key: string, done?: () => void) => {
                delete state.local[key];
                done?.();
            },
        },
    },
} as unknown as typeof chrome;

const respond = (status: number, body = "") =>
    ({ ok: status >= 200 && status < 300, status, text: async () => body }) as unknown as Response;
global.fetch = jest.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    if ((init.headers as Record<string, string>)?.Authorization !== `Basic ${btoa(`user:${state.password}`)}`)
        return respond(401);
    const path = new URL(String(input)).pathname;
    switch (init.method) {
        case "PROPFIND": {
            if (!state.folders.has(path)) return respond(404);
            const items = Object.keys(state.files)
                .filter((file) => file.startsWith(path))
                .map((file) => `<d:response><d:href>${file}</d:href></d:response>`);
            return respond(207, `<d:multistatus xmlns:d="DAV:">${items.join("")}</d:multistatus>`);
        }
        case "MKCOL":
            state.folders.add(path);
            return respond(201);
        case "PUT":
            state.files[path] = String(init.body);
            return respond(201);
        case "DELETE":
            delete state.files[path];
            return respond(204);
        default:
            return respond(405);
    }
}) as unknown as typeof fetch;

// eslint-disable-next-line @typescript-eslint/no-var-requires
const autoBackup = require("../src/backup/webdavAutoBackup") as typeof import("../src/backup/webdavAutoBackup");
const {
    isDailyBackupDue,
    runWebDavAutoBackup,
    setupWebDavAutoBackup,
    shouldBackupAfterSyncChange,
    WEBDAV_CHANGE_ALARM,
    WEBDAV_DAILY_ALARM,
} = autoBackup;

const source = {
    ready: Promise.resolve(),
    sync: () => ({ darkMode: true, userID: "private" }),
    local: () => ({ uploaderSkipRules: [{ uid: "1", seconds: 3 }] }),
};
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const settings = (patch: Partial<WebDavSettings> = {}): WebDavSettings => ({
    url: "https://dav.example.com/dav/",
    username: "user",
    password: "pass",
    directory: "BilibiliSponsorBlockNext",
    includeUserID: false,
    autoBackup: "daily",
    ...patch,
});
const stored = () => state.local[WEBDAV_SETTINGS_STORAGE_KEY] as WebDavSettings;

beforeEach(() => {
    state.local = {};
    state.alarms.clear();
    state.permission = true;
    state.files = {};
    state.folders = new Set(["/dav/"]);
    state.password = "pass";
    (global.fetch as jest.Mock).mockClear();
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

test("daily backups are due after 24 hours, without a previous backup, or with a clock in the future", () => {
    const now = Date.parse("2026-12-09T12:00:00Z");
    expect(isDailyBackupDue({}, now)).toBe(true);
    expect(isDailyBackupDue({ lastBackupAt: "2026-12-09T00:00:00Z" }, now)).toBe(false);
    expect(isDailyBackupDue({ lastBackupAt: "2026-12-08T11:59:59Z" }, now)).toBe(true);
    expect(isDailyBackupDue({ lastBackupAt: "2027-01-01T00:00:00Z" }, now)).toBe(true);
});

test("skip statistics alone do not count as a settings change", () => {
    expect(shouldBackupAfterSyncChange(["minutesSaved", "skipCount"])).toBe(false);
    expect(shouldBackupAfterSyncChange(["bsb.accountBackup.protection", "bsb.accountBackup." + "a".repeat(64)])).toBe(
        false,
    );
    expect(shouldBackupAfterSyncChange(["skipCount", "whitelistedChannels__0"])).toBe(true);
});

test("uploads a snapshot and records the backup time", async () => {
    state.local[WEBDAV_SETTINGS_STORAGE_KEY] = settings({ lastAutoBackupError: { time: "t", message: "old" } });
    await runWebDavAutoBackup(source);
    const latest = JSON.parse(state.files["/dav/BilibiliSponsorBlockNext/latest.json"]);
    expect(latest.sync).toEqual({ darkMode: true });
    expect(latest.local).toEqual({ uploaderSkipRules: [{ uid: "1", seconds: 3 }] });
    expect(stored().lastBackupAt).toBe(latest.createdAt);
    expect(stored().lastAutoBackupError).toBeUndefined();
});

test("records failures without throwing", async () => {
    state.local[WEBDAV_SETTINGS_STORAGE_KEY] = settings();
    state.password = "rotated";
    await runWebDavAutoBackup(source);
    expect(stored().lastAutoBackupError?.message).toBe("webdavErrorAuth");
    expect(stored().lastBackupAt).toBeUndefined();

    state.permission = false;
    await runWebDavAutoBackup(source);
    expect(stored().lastAutoBackupError?.message).toBe("webdavErrorPermission");
});

test("does nothing when auto backup is off", async () => {
    state.local[WEBDAV_SETTINGS_STORAGE_KEY] = settings({ autoBackup: "off" });
    await runWebDavAutoBackup(source);
    expect(global.fetch).not.toHaveBeenCalled();
});

test("schedules alarms from the stored mode and debounces backups after changes", async () => {
    state.local[WEBDAV_SETTINGS_STORAGE_KEY] = settings({ autoBackup: "onChange" });
    setupWebDavAutoBackup(source);
    await flush();
    expect(state.alarms.has(WEBDAV_DAILY_ALARM)).toBe(false);

    const emitSync = (keys: string[]) =>
        state.storageListeners.forEach((listener) =>
            listener(Object.fromEntries(keys.map((key) => [key, {}])), "sync"),
        );
    emitSync(["skipCount"]);
    await flush();
    expect(state.alarms.has(WEBDAV_CHANGE_ALARM)).toBe(false);
    chrome.storage.local.set({ unsubmittedSegments: { video: [] } });
    await flush();
    expect(state.alarms.get(WEBDAV_CHANGE_ALARM)).toEqual({ delayInMinutes: 5 });
    state.alarms.clear();
    emitSync(["darkMode"]);
    await flush();
    expect(state.alarms.get(WEBDAV_CHANGE_ALARM)).toEqual({ delayInMinutes: 5 });

    state.alarmListeners.forEach((listener) => listener({ name: WEBDAV_CHANGE_ALARM }));
    await flush();
    await flush();
    await flush();
    expect(state.files["/dav/BilibiliSponsorBlockNext/latest.json"]).toBeDefined();

    // Switching to daily replaces the change alarm with the periodic check.
    chrome.storage.local.set({ [WEBDAV_SETTINGS_STORAGE_KEY]: { ...stored(), autoBackup: "daily" } });
    await flush();
    expect(state.alarms.has(WEBDAV_CHANGE_ALARM)).toBe(false);
    expect(state.alarms.get(WEBDAV_DAILY_ALARM)).toMatchObject({ periodInMinutes: 60 });

    // A recent backup is not repeated by the periodic check.
    (global.fetch as jest.Mock).mockClear();
    state.alarmListeners.forEach((listener) => listener({ name: WEBDAV_DAILY_ALARM }));
    await flush();
    expect(global.fetch).not.toHaveBeenCalled();
});
