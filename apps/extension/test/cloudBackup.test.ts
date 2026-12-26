/** @jest-environment jsdom */
import {
    applyBackupSnapshot,
    BackupFormatError,
    createBackupSnapshot,
    parseBackupSnapshot,
    summarizeBackupSnapshot,
} from "../src/backup/snapshot";
import {
    formatWebDavHistoryName,
    getWebDavPermissionOrigin,
    isInsecureWebDavUrl,
    listWebDavBackupVersions,
    normalizeWebDavSettings,
    omitCloudBackupSecrets,
    parseWebDavHistoryDate,
    parsePropfindEntries,
    WEBDAV_SETTINGS_STORAGE_KEY,
    WebDavClient,
    WebDavError,
} from "../src/backup/webdav";

const now = new Date("2026-12-09T14:30:05Z");

describe("backup snapshot", () => {
    const sync = { userID: "secret-id", darkMode: false, whitelistedChannels: ["1"], minutesSaved: 3 };
    const local = {
        uploaderSkipRules: [{ uid: "1", seconds: 5 }],
        customSkipSound: null,
        serverMetadata: { cached: true },
        [WEBDAV_SETTINGS_STORAGE_KEY]: { password: "p" },
    };

    test("omits the private user ID and local caches unless opted in", () => {
        const snapshot = createBackupSnapshot(sync, local, { includeUserID: false, extensionVersion: "0.20.0", now });
        expect(snapshot.sync).not.toHaveProperty("userID");
        expect(snapshot.includesUserID).toBe(false);
        expect(snapshot.local).toEqual({ uploaderSkipRules: [{ uid: "1", seconds: 5 }] });
        expect(snapshot.createdAt).toBe("2026-12-09T14:30:05.000Z");

        const withID = createBackupSnapshot(sync, local, { includeUserID: true, extensionVersion: "0.20.0", now });
        expect(withID.sync.userID).toBe("secret-id");
        expect(withID.includesUserID).toBe(true);
    });

    test("round-trips through JSON and summarizes contents", () => {
        const snapshot = createBackupSnapshot(sync, local, { includeUserID: false, extensionVersion: "0.20.0", now });
        const parsed = parseBackupSnapshot(JSON.stringify(snapshot));
        expect(parsed).toEqual(snapshot);
        expect(summarizeBackupSnapshot(parsed)).toEqual({
            createdAt: "2026-12-09T14:30:05.000Z",
            extensionVersion: "0.20.0",
            includesUserID: false,
            syncKeyCount: 3,
            localKeys: ["uploaderSkipRules"],
        });
    });

    test("rejects foreign or newer files", () => {
        expect(() => parseBackupSnapshot("not json")).toThrow(BackupFormatError);
        expect(() => parseBackupSnapshot(JSON.stringify({ darkMode: true }))).toThrow(BackupFormatError);
        expect(() =>
            parseBackupSnapshot(JSON.stringify({ format: "bsb-next-backup", schemaVersion: 99, sync: {}, local: {} })),
        ).toThrow(BackupFormatError);
    });

    test("applies only known sync keys and keeps the current user ID when the backup has none", () => {
        const snapshot = parseBackupSnapshot(
            JSON.stringify({
                format: "bsb-next-backup",
                schemaVersion: 1,
                includesUserID: false,
                sync: { darkMode: true, userID: "planted", removedLongAgo: 1 },
                local: { uploaderSkipRules: [], serverMetadata: {} },
            }),
        );
        const target = { config: { userID: "mine" } as Record<string, unknown>, local: {} as Record<string, unknown> };
        const applied = applyBackupSnapshot(snapshot, target, ["darkMode", "userID"]);
        expect(applied).toEqual({ syncKeys: ["darkMode"], localKeys: ["uploaderSkipRules"] });
        expect(target.config).toEqual({ userID: "mine", darkMode: true });
        expect(target.local).toEqual({ uploaderSkipRules: [] });
    });
});

describe("WebDAV helpers", () => {
    test("strips stored credentials from local exports", () => {
        expect(omitCloudBackupSecrets({ a: 1, [WEBDAV_SETTINGS_STORAGE_KEY]: { password: "p" } })).toEqual({ a: 1 });
    });

    test("derives permission origins and flags plain HTTP", () => {
        expect(getWebDavPermissionOrigin("https://dav.jianguoyun.com:443/dav/")).toBe("https://dav.jianguoyun.com/*");
        expect(() => getWebDavPermissionOrigin("ftp://example.com")).toThrow(WebDavError);
        expect(() => getWebDavPermissionOrigin("https://user:pass@example.com/")).toThrow(WebDavError);
        expect(isInsecureWebDavUrl("http://nas.lan/dav")).toBe(true);
        expect(isInsecureWebDavUrl("http://127.0.0.1:5005/")).toBe(false);
        expect(isInsecureWebDavUrl("https://nas.lan/dav")).toBe(false);
    });

    test("names history files in UTC", () => {
        expect(formatWebDavHistoryName(now)).toBe("bsb-next-20261209-143005.json");
    });

    test("parses PROPFIND responses with any namespace prefix", () => {
        const xml = `<?xml version="1.0"?>
            <D:multistatus xmlns:D="DAV:">
                <D:response><D:href>/dav/Bili%20Flash/</D:href></D:response>
                <D:response><D:href>/dav/Bili%20Flash/latest.json</D:href>
                    <D:propstat><D:prop><D:getlastmodified>Wed, 09 Dec 2026 14:30:05 GMT</D:getlastmodified></D:prop></D:propstat>
                </D:response>
                <D:response><D:href>https://dav.example.com/dav/Bili%20Flash/bsb-next-20261209-143005.json</D:href></D:response>
            </D:multistatus>`;
        expect(parsePropfindEntries(xml, "https://dav.example.com/dav/Bili%20Flash/")).toEqual([
            { name: "latest.json", lastModified: "Wed, 09 Dec 2026 14:30:05 GMT" },
            { name: "bsb-next-20261209-143005.json", lastModified: null },
        ]);
    });
});

describe("WebDAV history and auto-backup settings", () => {
    test("parses PROPFIND responses without DOMParser (service worker)", () => {
        const xml = `<?xml version="1.0"?>
            <multistatus xmlns="DAV:">
                <response><href>/dav/Bili%20Flash/</href></response>
                <response><href>/dav/Bili%20Flash/a&amp;b.json</href>
                    <propstat><prop><getlastmodified>Wed, 09 Dec 2026 14:30:05 GMT</getlastmodified></prop></propstat>
                </response>
                <lp1:response xmlns:lp1="DAV:"><lp1:href>/dav/Bili%20Flash/bsb-next-20261209-143005.json</lp1:href></lp1:response>
            </multistatus>`;
        const original = globalThis.DOMParser;
        Reflect.deleteProperty(globalThis, "DOMParser");
        try {
            expect(parsePropfindEntries(xml, "https://dav.example.com/dav/Bili%20Flash/")).toEqual([
                { name: "a&b.json", lastModified: "Wed, 09 Dec 2026 14:30:05 GMT" },
                { name: "bsb-next-20261209-143005.json", lastModified: null },
            ]);
        } finally {
            globalThis.DOMParser = original;
        }
    });

    test("lists latest first, then history copies newest first, ignoring other files", () => {
        const versions = listWebDavBackupVersions([
            { name: "bsb-next-20261201-000000.json", lastModified: null },
            { name: "notes.txt", lastModified: null },
            { name: "latest.json", lastModified: null },
            { name: "bsb-next-20261209-143005.json", lastModified: null },
        ]);
        expect(versions.map((version) => version.name)).toEqual([
            "latest.json",
            "bsb-next-20261209-143005.json",
            "bsb-next-20261201-000000.json",
        ]);
        expect(versions[0]).toMatchObject({ latest: true, date: null });
        expect(versions[1].date?.toISOString()).toBe("2026-12-09T14:30:05.000Z");
        expect(parseWebDavHistoryDate("bsb-next-20261309-000000.json")).toBeNull();
        expect(parseWebDavHistoryDate("latest.json")).toBeNull();
        expect(listWebDavBackupVersions([])).toEqual([]);
    });

    test("auto backup is off unless a known mode is stored", () => {
        expect(normalizeWebDavSettings({ url: "https://dav.example.com" })?.autoBackup).toBe("off");
        expect(normalizeWebDavSettings({ url: "https://dav.example.com", autoBackup: "hourly" })?.autoBackup).toBe(
            "off",
        );
        expect(normalizeWebDavSettings({ url: "https://dav.example.com", autoBackup: "daily" })?.autoBackup).toBe(
            "daily",
        );
        expect(
            normalizeWebDavSettings({ url: "https://x", lastAutoBackupError: { time: "t", message: "m" } })
                ?.lastAutoBackupError,
        ).toEqual({ time: "t", message: "m" });
        expect(
            normalizeWebDavSettings({ url: "https://x", lastAutoBackupError: { time: 1 } })?.lastAutoBackupError,
        ).toBeUndefined();
    });
});

type Call = { method: string; url: string; headers: Record<string, string>; body?: string };

function fakeServer(files: Record<string, string>, folders: Set<string>, options: { password?: string } = {}) {
    const calls: Call[] = [];
    const respond = (status: number, body = "") =>
        ({ ok: status >= 200 && status < 300, status, text: async () => body }) as unknown as Response;
    const fetchImpl = async (url: string, init: RequestInit = {}) => {
        const headers = (init.headers ?? {}) as Record<string, string>;
        const method = init.method ?? "GET";
        calls.push({ method, url, headers, body: init.body as string | undefined });
        const expected = `Basic ${btoa(`user:${options.password ?? "pass"}`)}`;
        if (headers.Authorization !== expected) return respond(401);
        const path = new URL(url).pathname;
        switch (method) {
            case "PROPFIND": {
                if (!folders.has(path)) return respond(404);
                if (headers.Depth === "0") return respond(207, "<multistatus xmlns='DAV:'/>");
                const items = Object.keys(files)
                    .filter((file) => file.startsWith(path))
                    .map((file) => `<d:response><d:href>${file}</d:href></d:response>`)
                    .join("");
                return respond(
                    207,
                    `<d:multistatus xmlns:d="DAV:"><d:response><d:href>${path}</d:href></d:response>${items}</d:multistatus>`,
                );
            }
            case "MKCOL":
                folders.add(path);
                return respond(201);
            case "PUT":
                files[path] = init.body as string;
                return respond(201);
            case "GET":
                return path in files ? respond(200, files[path]) : respond(404);
            case "DELETE":
                delete files[path];
                return respond(204);
        }
        return respond(405);
    };
    return { calls, fetchImpl };
}

describe("WebDavClient", () => {
    const settings = {
        url: "https://dav.example.com/dav",
        username: "user",
        password: "pass",
        directory: "Apps/BilibiliSponsorBlockNext",
    };

    test("creates missing folders level by level, then writes history and latest", async () => {
        const files: Record<string, string> = {};
        const folders = new Set(["/dav/"]);
        const { calls, fetchImpl } = fakeServer(files, folders);
        const client = new WebDavClient(settings, fetchImpl);

        expect(client.directoryUrl).toBe("https://dav.example.com/dav/Apps/BilibiliSponsorBlockNext/");
        const name = await client.backup('{"a":1}', now);

        expect(name).toBe("bsb-next-20261209-143005.json");
        expect(calls.filter((call) => call.method === "MKCOL").map((call) => call.url)).toEqual([
            "https://dav.example.com/dav/Apps/",
            "https://dav.example.com/dav/Apps/BilibiliSponsorBlockNext/",
        ]);
        expect(files["/dav/Apps/BilibiliSponsorBlockNext/latest.json"]).toBe('{"a":1}');
        expect(files["/dav/Apps/BilibiliSponsorBlockNext/bsb-next-20261209-143005.json"]).toBe('{"a":1}');
        expect(await client.get("latest.json")).toBe('{"a":1}');
        expect(calls.every((call) => call.headers.Authorization?.startsWith("Basic "))).toBe(true);
    });

    test("keeps only the newest history copies", async () => {
        const dir = "/dav/Apps/BilibiliSponsorBlockNext/";
        const files: Record<string, string> = { [`${dir}latest.json`]: "{}", [`${dir}notes.txt`]: "keep" };
        for (let day = 1; day <= 12; day++)
            files[`${dir}bsb-next-202612${String(day).padStart(2, "0")}-000000.json`] = "{}";
        const { fetchImpl } = fakeServer(files, new Set(["/dav/", "/dav/Apps/", dir]));
        const removed = await new WebDavClient(settings, fetchImpl).pruneHistory(10);

        expect(removed).toEqual(["bsb-next-20261202-000000.json", "bsb-next-20261201-000000.json"]);
        expect(Object.keys(files)).toEqual(
            expect.arrayContaining([`${dir}latest.json`, `${dir}notes.txt`, `${dir}bsb-next-20261212-000000.json`]),
        );
        expect(Object.keys(files)).not.toContain(`${dir}bsb-next-20261201-000000.json`);
    });

    test("reports bad credentials and missing backups distinctly", async () => {
        const { fetchImpl } = fakeServer({}, new Set(["/dav/", "/dav/Apps/", "/dav/Apps/BilibiliSponsorBlockNext/"]), {
            password: "other",
        });
        await expect(new WebDavClient(settings, fetchImpl).ensureDirectory()).rejects.toMatchObject({
            kind: "auth",
            status: 401,
        });

        const ok = fakeServer({}, new Set(["/dav/", "/dav/Apps/", "/dav/Apps/BilibiliSponsorBlockNext/"]));
        await expect(new WebDavClient(settings, ok.fetchImpl).get("latest.json")).rejects.toMatchObject({
            kind: "notFound",
        });
    });

    test("wraps network failures", async () => {
        const client = new WebDavClient(settings, async () => {
            throw new TypeError("Failed to fetch");
        });
        await expect(client.ensureDirectory()).rejects.toMatchObject({ kind: "network" });
    });
});
