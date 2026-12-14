import * as CompileConfig from "../../config.json";
import Config from "../config";
import { getEffectiveServers } from "../config/serverPreferences";
import { getHash } from "../utils/hash";
import { importSeed, legacySeed, saveSigner, signedPost, storedSeed, storedSigner } from "./accountKey";

// Never inherit permission to send the legacy ID from server preferences or OTA updates.
const automaticMigrationServer = "https://bsb.wuyuan.dev";

export const accountServer = () =>
    Config.config.testingServer ? CompileConfig.testingServerAddress : getEffectiveServers().primary;

function readAccount(response: Response, url: URL) {
    if (response.status === 404) {
        throw Error(`${url.origin} · HTTP 404 · ${chrome.i18n.getMessage("accountAuthUnavailable")}`);
    }
    if (!response.ok) throw Error("HTTP " + response.status);
    return response.json();
}

function authURL(server: string) {
    const url = new URL(server + "/api/federation/auth");
    if (
        url.protocol !== "https:" &&
        !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    ) {
        throw Error(chrome.i18n.getMessage("accountSecureOrigin"));
    }
    return url;
}

async function checkBinding(server: string, key: string, signer: CryptoKey, id: string, manualConsent?: () => boolean) {
    const url = authURL(server);
    const account = await readAccount(await signedPost(url, {}, key, signer), url);
    if (account.key !== key || typeof account.user !== "string" || !/^[a-f\d]{64}$/.test(account.user))
        throw Error(chrome.i18n.getMessage("accountResponseInvalid"));
    // The federation returns the key-only account when no trusted legacy link exists.
    const migrationMissing = !!id && account.user === (await getHash("BSB/decentration/account/v1\0" + key, 1));
    if (id && !migrationMissing && account.user !== (await getHash(id)))
        throw Error(chrome.i18n.getMessage("accountResponseInvalid"));
    if (migrationMissing && (server === automaticMigrationServer || manualConsent)) {
        if ((await importSeed(await legacySeed(id))).key !== key)
            throw Error(chrome.i18n.getMessage("accountCredentialMismatch"));
        const expectedUser = await getHash(id);
        if (server !== accountServer() || (manualConsent && !manualConsent()))
            throw Error(chrome.i18n.getMessage("accountVerifyServer"));
        const response = await fetch(url.href, {
            method: "POST",
            redirect: "error",
            cache: "no-store",
            signal: AbortSignal.timeout(15000),
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ s: id }),
        });
        const migrated = await readAccount(response, url);
        if (migrated.key !== key || migrated.user !== expectedUser)
            throw Error(chrome.i18n.getMessage("accountResponseInvalid"));
        return { key, user: expectedUser, migrationMissing: false };
    }
    return { key, user: account.user as string, migrationMissing };
}

async function activate(seed: string, id: string, server: string, restoring = false) {
    const pair = await importSeed(seed);
    const account = await checkBinding(server, pair.key, pair.privateKey, id);
    await saveSigner(pair.key, pair.privateKey, seed);
    if (server !== accountServer()) throw Error(chrome.i18n.getMessage("accountVerifyServer"));
    if (!restoring && id !== Config.config.userID) return;
    Config.local.signingAccount = { ...account, server };
    if ((Config.config.userID || "") !== id) Config.config.userID = id || null;
    Config.local.legacyAccountSelected = false;
}

export async function restoreCredentials(privateKey: string, userID: string) {
    const id = userID.trim(),
        seed = privateKey.trim().toLowerCase();
    if (!seed && !id) throw Error(chrome.i18n.getMessage("accountSeedInvalid"));
    const derived = id && (await legacySeed(id));
    if (derived && seed && derived !== seed) throw Error(chrome.i18n.getMessage("accountCredentialMismatch"));
    const server = accountServer();
    await navigator.locks.request("bsb-account", () => activate(seed || derived, id, server, true));
}

export async function verifyCurrentAccount(force = false) {
    await Config.ready;
    await navigator.locks.request("bsb-account", async () => {
        const id = Config.config.userID || "";
        const server = accountServer();
        const current = Config.local.signingAccount;
        if (!current) {
            if (id && (force || !Config.local.legacyAccountSelected)) await activate(await legacySeed(id), id, server);
            return;
        }
        if (!force && current.server === server && !(current.migrationMissing && server === automaticMigrationServer))
            return;
        const signer = await storedSigner(current.key);
        const account = await checkBinding(server, current.key, signer, id);
        if (
            server === accountServer() &&
            current.key === Config.local.signingAccount?.key &&
            id === (Config.config.userID || "")
        )
            Config.local.signingAccount = { ...account, server };
    });
}

export async function migrateLegacyAccount(server: string, key: string) {
    await navigator.locks.request("bsb-account", async () => {
        const id = Config.config.userID;
        const isCurrent = () =>
            server === accountServer() &&
            Config.local.signingAccount?.server === server &&
            Config.local.signingAccount.key === key &&
            Config.config.userID === id;
        if (!id || !isCurrent() || !Config.local.signingAccount.migrationMissing)
            throw Error(chrome.i18n.getMessage("accountCredentialMismatch"));
        // Recheck in case a trusted peer synchronized the binding since the prompt was shown.
        const binding = await checkBinding(server, key, await storedSigner(key), id, isCurrent);
        if (isCurrent()) Config.local.signingAccount = { ...binding, server };
    });
}

export async function exportCredentials() {
    const id = Config.config.userID || "",
        account = Config.local.signingAccount;
    if (!account) return { privateKey: id ? await legacySeed(id) : "", userID: id };
    let seed = await storedSeed(account.key);
    const derived = id && (await legacySeed(id));
    if (!seed && derived && (await importSeed(derived)).key === account.key) seed = derived;
    if (!seed) throw Error(chrome.i18n.getMessage("accountSeedMissing"));
    return { privateKey: seed, userID: derived === seed ? id : "" };
}
