/**
 * Minimal WebDAV client for settings backup (Nextcloud, Jianguoyun, Alist, NAS, ...).
 * Runs on extension pages, which may cross origins once the host permission is granted.
 */

export const WEBDAV_SETTINGS_STORAGE_KEY = "cloudBackupWebDav";
export const WEBDAV_LATEST_FILE = "latest.json";
export const WEBDAV_HISTORY_LIMIT = 10;
export const WEBDAV_DEFAULT_DIRECTORY = "BilibiliSponsorBlockNext";
const WEBDAV_HISTORY_PATTERN = /^bsb-next-\d{8}-\d{6}\.json$/;
const WEBDAV_TIMEOUT_MS = 20000;

export type WebDavAutoBackupMode = "off" | "onChange" | "daily";
export const WEBDAV_AUTO_BACKUP_MODES: readonly WebDavAutoBackupMode[] = ["off", "onChange", "daily"];

export interface WebDavAutoBackupError {
    /** ISO time of the failed attempt. */
    time: string;
    /** Localized description shown on the options page. */
    message: string;
}

export interface WebDavSettings {
    url: string;
    username: string;
    password: string;
    directory: string;
    includeUserID: boolean;
    lastBackupAt?: string;
    /** Background backups; off unless the user opts in. */
    autoBackup?: WebDavAutoBackupMode;
    lastAutoBackupError?: WebDavAutoBackupError;
}

export type WebDavErrorKind = "invalidUrl" | "auth" | "notFound" | "network" | "timeout" | "http";

export class WebDavError extends Error {
    constructor(
        readonly kind: WebDavErrorKind,
        readonly status?: number,
        message?: string,
    ) {
        super(message ?? (status ? `WebDAV ${kind} (${status})` : `WebDAV ${kind}`));
        this.name = "WebDavError";
    }
}

export interface WebDavEntry {
    name: string;
    lastModified: string | null;
}

/** Secrets must never leave the device through the local-data export. */
export function omitCloudBackupSecrets<T extends Record<string, unknown>>(data: T): T {
    if (!data || !(WEBDAV_SETTINGS_STORAGE_KEY in data)) return data;
    const copy = { ...data };
    delete copy[WEBDAV_SETTINGS_STORAGE_KEY];
    return copy;
}

export function normalizeWebDavSettings(value: unknown): WebDavSettings | null {
    if (typeof value !== "object" || value === null) return null;
    const raw = value as Partial<WebDavSettings>;
    if (typeof raw.url !== "string" || !raw.url) return null;
    return {
        url: raw.url,
        username: typeof raw.username === "string" ? raw.username : "",
        password: typeof raw.password === "string" ? raw.password : "",
        directory: typeof raw.directory === "string" ? raw.directory : WEBDAV_DEFAULT_DIRECTORY,
        includeUserID: raw.includeUserID === true,
        lastBackupAt: typeof raw.lastBackupAt === "string" ? raw.lastBackupAt : undefined,
        autoBackup: WEBDAV_AUTO_BACKUP_MODES.includes(raw.autoBackup) ? raw.autoBackup : "off",
        lastAutoBackupError:
            typeof raw.lastAutoBackupError?.time === "string" && typeof raw.lastAutoBackupError?.message === "string"
                ? { time: raw.lastAutoBackupError.time, message: raw.lastAutoBackupError.message }
                : undefined,
    };
}

function parseServerUrl(url: string): URL {
    let parsed: URL;
    try {
        parsed = new URL(url.trim());
    } catch {
        throw new WebDavError("invalidUrl");
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new WebDavError("invalidUrl");
    if (parsed.username || parsed.password) throw new WebDavError("invalidUrl");
    parsed.search = "";
    parsed.hash = "";
    if (!parsed.pathname.endsWith("/")) parsed.pathname += "/";
    return parsed;
}

export function splitWebDavDirectory(directory: string): string[] {
    return directory
        .split(/[\\/]+/)
        .map((segment) => segment.trim())
        .filter((segment) => segment && segment !== "." && segment !== "..");
}

/** Host permission pattern requested before talking to the server. */
export function getWebDavPermissionOrigin(url: string): string {
    const parsed = parseServerUrl(url);
    return `${parsed.protocol}//${parsed.hostname}/*`;
}

export function isInsecureWebDavUrl(url: string): boolean {
    try {
        const parsed = new URL(url.trim());
        return parsed.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
    } catch {
        return false;
    }
}

export function formatWebDavHistoryName(date: Date): string {
    const pad = (value: number) => String(value).padStart(2, "0");
    return `bsb-next-${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(
        date.getUTCHours(),
    )}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}.json`;
}

/** UTC time encoded in a history file name, or null for other files. */
export function parseWebDavHistoryDate(name: string): Date | null {
    const match = /^bsb-next-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.json$/.exec(name);
    if (!match) return null;
    const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
    const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
    // Reject out-of-range fields instead of letting Date roll them over.
    return date.getUTCMonth() === month - 1 &&
        date.getUTCDate() === day &&
        date.getUTCHours() === hour &&
        date.getUTCMinutes() === minute &&
        date.getUTCSeconds() === second
        ? date
        : null;
}

export interface WebDavBackupVersion {
    name: string;
    /** Backup time for history copies; null for latest.json. */
    date: Date | null;
    latest: boolean;
}

/** Restorable files in a backup directory: latest.json first, then history copies newest first. */
export function listWebDavBackupVersions(entries: readonly WebDavEntry[]): WebDavBackupVersion[] {
    const names = new Set(entries.map((entry) => entry.name));
    const history = [...names]
        .filter((name) => WEBDAV_HISTORY_PATTERN.test(name))
        .sort()
        .reverse()
        .map((name) => ({ name, date: parseWebDavHistoryDate(name), latest: false }));
    return names.has(WEBDAV_LATEST_FILE)
        ? [{ name: WEBDAV_LATEST_FILE, date: null, latest: true }, ...history]
        : history;
}

function encodeBasicAuth(username: string, password: string): string {
    const bytes = new TextEncoder().encode(`${username}:${password}`);
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return `Basic ${btoa(binary)}`;
}

const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeXmlText(text: string): string {
    return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (entity, name: string) => {
        if (name[0] !== "#") return XML_ENTITIES[name.toLowerCase()] ?? entity;
        const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : entity;
    });
}

/**
 * Service workers have no DOMParser. PROPFIND bodies are flat enough to read
 * by local element name; the namespace prefix varies between servers.
 */
function readPropfindResponses(xml: string): { href: string | null; lastModified: string | null }[] {
    if (typeof DOMParser !== "undefined") {
        const doc = new DOMParser().parseFromString(xml, "application/xml");
        return Array.from(doc.getElementsByTagNameNS("DAV:", "response")).map((response) => ({
            href: response.getElementsByTagNameNS("DAV:", "href")[0]?.textContent?.trim() || null,
            lastModified: response.getElementsByTagNameNS("DAV:", "getlastmodified")[0]?.textContent?.trim() ?? null,
        }));
    }
    const element = (name: string) =>
        new RegExp(`<(?:[\\w.-]+:)?${name}\\b[^>]*>([\\s\\S]*?)</(?:[\\w.-]+:)?${name}>`, "i");
    const responses = xml.match(new RegExp(element("response").source, "gi")) ?? [];
    return responses.map((response) => {
        const href = element("href").exec(response)?.[1];
        const lastModified = element("getlastmodified").exec(response)?.[1];
        return {
            href: href ? decodeXmlText(href).trim() || null : null,
            lastModified: lastModified !== undefined ? decodeXmlText(lastModified).trim() : null,
        };
    });
}

export function parsePropfindEntries(xml: string, directoryUrl: string): WebDavEntry[] {
    const base = new URL(directoryUrl);
    const entries: WebDavEntry[] = [];
    for (const { href, lastModified } of readPropfindResponses(xml)) {
        if (!href) continue;
        let path: string;
        try {
            path = new URL(href, base).pathname;
        } catch {
            continue;
        }
        if (path.endsWith("/")) continue;
        let name = path.slice(path.lastIndexOf("/") + 1);
        try {
            name = decodeURIComponent(name);
        } catch {
            // Keep the raw segment when the server sends a malformed escape.
        }
        entries.push({ name, lastModified });
    }
    return entries;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class WebDavClient {
    private readonly serverUrl: URL;
    private readonly segments: string[];
    private readonly authorization: string | null;

    constructor(
        settings: Pick<WebDavSettings, "url" | "username" | "password" | "directory">,
        private readonly fetchImpl: FetchLike = (input, init) => fetch(input, init),
    ) {
        this.serverUrl = parseServerUrl(settings.url);
        this.segments = splitWebDavDirectory(settings.directory);
        this.authorization =
            settings.username || settings.password ? encodeBasicAuth(settings.username, settings.password) : null;
    }

    get directoryUrl(): string {
        return this.urlFor(this.segments.length, true);
    }

    fileUrl(name: string): string {
        return `${this.directoryUrl}${encodeURIComponent(name)}`;
    }

    private urlFor(depth: number, trailingSlash: boolean): string {
        const path = this.segments.slice(0, depth).map(encodeURIComponent).join("/");
        const url = new URL(this.serverUrl.toString());
        url.pathname = `${this.serverUrl.pathname}${path}${path && trailingSlash ? "/" : ""}`;
        return url.toString();
    }

    private async request(
        method: string,
        url: string,
        init: { body?: string; headers?: Record<string, string> } = {},
    ): Promise<Response> {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), WEBDAV_TIMEOUT_MS);
        const headers: Record<string, string> = { ...init.headers };
        if (this.authorization) headers.Authorization = this.authorization;
        try {
            return await this.fetchImpl(url, {
                method,
                headers,
                body: init.body,
                credentials: "omit",
                cache: "no-store",
                redirect: "follow",
                signal: controller.signal,
            });
        } catch (error) {
            if (controller.signal.aborted) throw new WebDavError("timeout");
            throw new WebDavError("network", undefined, error instanceof Error ? error.message : undefined);
        } finally {
            clearTimeout(timer);
        }
    }

    private static fail(response: Response): never {
        if (response.status === 401 || response.status === 403) throw new WebDavError("auth", response.status);
        if (response.status === 404) throw new WebDavError("notFound", response.status);
        throw new WebDavError("http", response.status);
    }

    private async propfind(url: string, depth: 0 | 1): Promise<Response> {
        return this.request("PROPFIND", url, {
            headers: { Depth: String(depth), "Content-Type": "application/xml; charset=utf-8" },
            body: '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:getlastmodified/><d:resourcetype/></d:prop></d:propfind>',
        });
    }

    /** Verifies credentials and creates the backup directory (one level at a time) when missing. */
    async ensureDirectory(): Promise<void> {
        const root = await this.propfind(this.urlFor(0, true), 0);
        if (!root.ok) WebDavClient.fail(root);

        for (let depth = 1; depth <= this.segments.length; depth++) {
            const url = this.urlFor(depth, true);
            const existing = await this.propfind(url, 0);
            if (existing.ok) continue;
            if (existing.status !== 404) WebDavClient.fail(existing);
            const created = await this.request("MKCOL", url);
            // 405 means another client created it between the two requests.
            if (!created.ok && created.status !== 405) WebDavClient.fail(created);
        }
    }

    async list(): Promise<WebDavEntry[]> {
        const response = await this.propfind(this.directoryUrl, 1);
        if (!response.ok) WebDavClient.fail(response);
        return parsePropfindEntries(await response.text(), this.directoryUrl);
    }

    async put(name: string, body: string): Promise<void> {
        const response = await this.request("PUT", this.fileUrl(name), {
            body,
            headers: { "Content-Type": "application/json; charset=utf-8" },
        });
        if (!response.ok) WebDavClient.fail(response);
    }

    async get(name: string): Promise<string> {
        const response = await this.request("GET", this.fileUrl(name));
        if (!response.ok) WebDavClient.fail(response);
        return response.text();
    }

    async remove(name: string): Promise<void> {
        const response = await this.request("DELETE", this.fileUrl(name));
        if (!response.ok && response.status !== 404) WebDavClient.fail(response);
    }

    /** Writes the latest snapshot plus a timestamped copy, then trims old copies. */
    async backup(body: string, now: Date = new Date()): Promise<string> {
        await this.ensureDirectory();
        const historyName = formatWebDavHistoryName(now);
        await this.put(historyName, body);
        await this.put(WEBDAV_LATEST_FILE, body);
        await this.pruneHistory();
        return historyName;
    }

    async pruneHistory(limit = WEBDAV_HISTORY_LIMIT): Promise<string[]> {
        const history = (await this.list())
            .map((entry) => entry.name)
            .filter((name) => WEBDAV_HISTORY_PATTERN.test(name))
            .sort()
            .reverse();
        const stale = history.slice(limit);
        for (const name of stale) await this.remove(name);
        return stale;
    }
}
