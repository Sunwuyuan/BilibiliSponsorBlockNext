import * as CompileConfig from "../../config.json";
import Config from "../config";
import { getEffectiveServers } from "../config/serverPreferences";
import { getHash } from "../utils/hash";
import { importSeed, legacySeed, saveSigner, signedPost, storedSeed, storedSigner } from "./accountKey";

export const accountServer = () =>
    Config.config.testingServer ? CompileConfig.testingServerAddress : getEffectiveServers().primary;

async function activate(seed: string, id: string, server: string) {
    const pair = await importSeed(seed);
    const url = new URL(server + "/api/federation/auth");
    if (
        url.protocol !== "https:" &&
        !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    ) {
        throw Error(chrome.i18n.getMessage("accountSecureOrigin"));
    }
    const expectedUser = id && (await getHash(id));
    let response = await signedPost(url, {}, pair.key, pair.privateKey);
    if (!response.ok) throw Error("HTTP " + response.status);
    let account = await response.json();
    if (account.key !== pair.key) throw Error(chrome.i18n.getMessage("accountResponseInvalid"));
    if (id && account.user !== expectedUser) {
        response = await fetch(url.href, {
            method: "POST",
            redirect: "error",
            cache: "no-store",
            signal: AbortSignal.timeout(15000),
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ s: id }),
        });
        if (!response.ok) throw Error("HTTP " + response.status);
        account = await response.json();
    }
    if (
        account.key !== pair.key ||
        typeof account.user !== "string" ||
        !/^[a-f\d]{64}$/.test(account.user) ||
        (id && expectedUser !== account.user)
    ) {
        throw Error(chrome.i18n.getMessage("accountResponseInvalid"));
    }
    await saveSigner(pair.key, pair.privateKey, seed);
    Config.local.signingAccount = { key: pair.key, user: account.user, server };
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
    await navigator.locks.request("bsb-account", () => activate(seed || derived, id, server));
}

export async function upgradeLegacyAccount() {
    await Config.ready;
    if (Config.local.signingAccount || Config.local.legacyAccountSelected || !Config.config.userID) return;
    await navigator.locks.request("bsb-account", async () => {
        const id = Config.config.userID;
        if (id && !Config.local.signingAccount && !Config.local.legacyAccountSelected) {
            const server = accountServer();
            // Automatic migration only discloses the legacy credential to the shipped or explicitly selected server.
            if (
                ![
                    CompileConfig.serverAddress,
                    CompileConfig.testingServerAddress,
                    Config.config.serverPreferences.primary,
                ].includes(server)
            )
                return;
            await activate(await legacySeed(id), id, server);
        }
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

export async function verifyStoredAccount() {
    const { key } = Config.local.signingAccount,
        server = accountServer();
    const response = await signedPost(new URL(server + "/api/federation/auth"), {}, key, await storedSigner(key));
    if (!response.ok) throw Error("HTTP " + response.status);
    const data = await response.json();
    if (data.key !== key || typeof data.user !== "string" || !/^[a-f\d]{64}$/.test(data.user))
        throw Error(chrome.i18n.getMessage("accountResponseInvalid"));
    Config.local.signingAccount = { key, user: data.user, server };
}
