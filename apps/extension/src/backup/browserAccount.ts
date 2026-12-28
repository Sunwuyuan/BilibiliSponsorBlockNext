import Config from "../config";
import { exportCredentials, restoreCredentials } from "../requests/accountCredentials";
import { browserBackupKey, importSeed, rememberBrowserBackupKey } from "../requests/accountKey";
import { chromeP } from "../utils/browserApi";
import { ACCOUNT_BACKUP_DISABLED, ACCOUNT_BACKUP_PREFIX } from "./browserKeys";

const protection = ACCOUNT_BACKUP_PREFIX + "protection";
const nameFor = (key: string) => ACCOUNT_BACKUP_PREFIX + key;
const encoder = new TextEncoder();
const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const decode = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const random = (size: number) => encode(crypto.getRandomValues(new Uint8Array(size)));
const locked = <T>(run: () => Promise<T>) => navigator.locks.request("bsb-browser-backup", run);

type Credentials = Awaited<ReturnType<typeof exportCredentials>>;
type Encrypted = { iv: string; ciphertext: string };
type Protection = Encrypted & { salt: string };
export type AccountBackup = { key: string; created: number; data: Credentials | Encrypted };

async function derive(password: string, salt: string) {
    const base = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveKey"]);
    return crypto.subtle.deriveKey(
        { name: "PBKDF2", hash: "SHA-256", iterations: 600000, salt: decode(salt) },
        base,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
    );
}

async function encrypt(key: CryptoKey, label: string, plaintext: string): Promise<Encrypted> {
    const iv = random(12);
    const bytes = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv: decode(iv), additionalData: encoder.encode(label) },
        key,
        encoder.encode(plaintext),
    );
    return { iv, ciphertext: encode(new Uint8Array(bytes)) };
}

async function decrypt(key: CryptoKey, label: string, value: Encrypted) {
    const bytes = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: decode(value.iv), additionalData: encoder.encode(label) },
        key,
        decode(value.ciphertext),
    );
    return new TextDecoder().decode(bytes);
}

export async function browserBackups() {
    const items = await chromeP.storage.sync.get(null);
    const records: AccountBackup[] = [];
    for (const [name, value] of Object.entries(items)) {
        if (!name.startsWith(ACCOUNT_BACKUP_PREFIX) || name === protection) continue;
        const record = value as AccountBackup;
        if (
            !record ||
            !/^[a-f0-9]{64}$/.test(record.key) ||
            nameFor(record.key) !== name ||
            !record.data ||
            !Number.isFinite(record.created)
        )
            throw Error("Invalid backup");
        records.push(record);
    }
    const guard = items[protection] === false ? undefined : (items[protection] as Protection | undefined);
    if (guard !== undefined && !guard?.salt) throw Error("Invalid protection");
    if (records.some(({ data }) => ("ciphertext" in data) !== Boolean(guard))) throw Error("Waiting for sync");
    if (!(protection in items) && (await browserBackupKey())) throw Error("Waiting for protection settings");
    return { guard, records: records.sort((a, b) => b.created - a.created) };
}

export async function browserBackupEnabled() {
    return !(await chromeP.storage.local.get(ACCOUNT_BACKUP_DISABLED))[ACCOUNT_BACKUP_DISABLED];
}

export function setBrowserBackupEnabled(enabled: boolean) {
    return locked(() => chromeP.storage.local.set({ [ACCOUNT_BACKUP_DISABLED]: !enabled }));
}

export function removeBrowserBackup(key: string) {
    return locked(async () => {
        if (!/^[a-f0-9]{64}$/.test(key)) throw Error("Invalid account");
        await chromeP.storage.local.set({ [ACCOUNT_BACKUP_DISABLED]: true });
        await chromeP.storage.sync.remove(nameFor(key));
    });
}

export class BackupLocked extends Error {}

async function unlock(guard?: Protection, password?: string) {
    if (!guard) return undefined;
    try {
        const key = password ? await derive(password, guard.salt) : await browserBackupKey();
        if (!key || (await decrypt(key, protection, guard)) !== protection) throw new BackupLocked();
        return key;
    } catch {
        throw new BackupLocked();
    }
}

async function readAccount(record: AccountBackup, key?: CryptoKey): Promise<Credentials> {
    const { data } = record;
    if (("ciphertext" in data) !== Boolean(key)) throw Error("Inconsistent backup protection");
    const account = "ciphertext" in data ? JSON.parse(await decrypt(key, nameFor(record.key), data)) : data;
    if (
        typeof account.privateKey !== "string" ||
        typeof account.userID !== "string" ||
        (await importSeed(account.privateKey)).key !== record.key
    )
        throw Error("Invalid account");
    return { privateKey: account.privateKey, userID: account.userID };
}

// Rewrite the marker and all account records in a single storage operation. Only a
// non-extractable derived key stays on this device for later automatic backups.
export function changeBackupPassword(current: string, next: string) {
    return locked(async () => {
        const { records, guard } = await browserBackups();
        if (guard && !current) throw new BackupLocked();
        const oldKey = await unlock(guard, current);
        const salt = random(16);
        const key = next ? await derive(next, salt) : undefined;
        const changes: Record<string, unknown> = {};
        for (const record of records) {
            const account = await readAccount(record, oldKey);
            const name = nameFor(record.key);
            changes[name] = { ...record, data: key ? await encrypt(key, name, JSON.stringify(account)) : account };
        }
        changes[protection] = key ? { salt, ...(await encrypt(key, protection, protection)) } : false;
        const latest = await browserBackups();
        if (JSON.stringify(latest) !== JSON.stringify({ guard, records })) throw Error("Backup changed");
        await chromeP.storage.sync.set(changes);
        await rememberBrowserBackupKey(key);
    });
}

export async function backupBrowserAccount(password?: string) {
    await Config.ready;
    return locked(async () => {
        if (!(await browserBackupEnabled())) return "disabled";
        const current = Config.local.signingAccount?.key;
        if (!current && !Config.config.userID) return "empty";
        const { guard, records } = await browserBackups();
        const cipher = await unlock(guard, password);
        if (cipher && password) await rememberBrowserBackupKey(cipher);
        // A new installation or a different active account must never replace another account's copy.
        if (current && records.some((r) => r.key === current)) return "exists";
        const account = await exportCredentials();
        const key = (await importSeed(account.privateKey)).key;
        if (current && current !== key) throw Error("Account changed");
        const name = nameFor(key);
        const data = cipher ? await encrypt(cipher, name, JSON.stringify(account)) : account;
        const latest = await chromeP.storage.sync.get([name, protection]);
        if (name in latest) return "exists";
        if (JSON.stringify(guard) !== JSON.stringify(latest[protection] || undefined))
            throw Error("Protection changed");
        await chromeP.storage.sync.set({ [name]: { key, created: Date.now(), data } });
        return "saved";
    });
}

export async function restoreBrowserAccount(publicKey: string, password: string) {
    const { guard, records } = await browserBackups();
    const record = records.find((r) => r.key === publicKey);
    if (!record) throw Error("Missing backup");
    if (guard && !password) throw new BackupLocked();
    const key = await unlock(guard, password);
    const account = await readAccount(record, key);
    await restoreCredentials(account.privateKey, account.userID);
    if (key) await rememberBrowserBackupKey(key);
}

export function setupBrowserBackup() {
    const attempt = () =>
        void backupBrowserAccount().catch(() => console.warn("[BSB] Browser account backup unavailable"));
    chrome.storage.onChanged.addListener((changes, area) => {
        if ((area === "local" && changes.signingAccount) || (area === "sync" && changes.userID)) attempt();
    });
    attempt();
}
