import * as CompileConfig from "../../config.json";
import Config from "../config";
import { normalizeServerAddress } from "../config/serverConfig";
import { getEffectiveServers } from "../config/serverPreferences";
import { getHash } from "../utils/hash";
import {
    generateRandomSeed,
    importSeed,
    isSecureSigningOrigin,
    legacySeed,
    saveSigner,
    signedPost,
    storedSeed,
    storedSigner,
} from "./accountKey";

// Never inherit permission to send the legacy ID from server preferences or OTA updates.
const automaticMigrationServer = "https://bsb.wuyuan.dev";

class RetryableAuthServerError extends Error {
    readonly retryable = true;
}

export const accountServer = () =>
    normalizeServerAddress(
        Config.config.testingServer ? CompileConfig.testingServerAddress : getEffectiveServers().primary,
    );

export function candidateAccountServers(preferredActiveServer?: string): string[] {
    if (Config.config.testingServer) {
        return [normalizeServerAddress(CompileConfig.testingServerAddress)].filter(Boolean);
    }
    const effective = getEffectiveServers();
    const raw = [effective.primary, ...(effective.mirrors ?? [])]
        .map(normalizeServerAddress)
        .filter((address) => Boolean(address) && isSecureSigningOrigin(address));
    const unique = [...new Set(raw)];
    if (unique.length === 0) {
        return [accountServer()].filter(Boolean);
    }
    const active = preferredActiveServer ? normalizeServerAddress(preferredActiveServer) : "";
    if (active && active !== unique[0] && unique.includes(active)) {
        // Keep primary first when primary is automaticMigrationServer unless already verified,
        // otherwise prioritize primary and place currently active healthy mirror right after primary.
        return [unique[0], active, ...unique.filter((item) => item !== unique[0] && item !== active)];
    }
    return unique;
}

function readAccount(response: Response, url: URL) {
    if (response.status === 404) {
        throw new RetryableAuthServerError(
            `${url.origin} · HTTP 404 · ${chrome.i18n.getMessage("accountAuthUnavailable")}`,
        );
    }
    if (response.status === 408 || response.status >= 500) {
        throw new RetryableAuthServerError("HTTP " + response.status);
    }
    if (!response.ok) throw Error("HTTP " + response.status);
    return response.json();
}

function isRetryableAuthFailure(error: unknown): boolean {
    if (error instanceof RetryableAuthServerError) return true;
    if (error instanceof TypeError) return true;
    if (error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError")) return true;
    return false;
}

function authURL(server: string) {
    const url = new URL(server + "/api/federation/auth");
    if (!isSecureSigningOrigin(url.origin)) {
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
        if (manualConsent ? !manualConsent() : !candidateAccountServers().includes(server))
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

async function checkBindingAcrossCandidates(
    candidates: string[],
    key: string,
    signer: CryptoKey,
    id: string,
): Promise<{ key: string; user: string; migrationMissing: boolean; server: string }> {
    let firstError: unknown = null;
    for (let index = 0; index < candidates.length; index++) {
        const server = candidates[index];
        try {
            const binding = await checkBinding(server, key, signer, id);
            return { ...binding, server };
        } catch (error) {
            if (index === 0) firstError = error;
            if (index < candidates.length - 1 && isRetryableAuthFailure(error)) {
                continue;
            }
            throw firstError ?? error;
        }
    }
    throw firstError ?? Error(chrome.i18n.getMessage("accountVerifyFailed"));
}

async function activate(seed: string, id: string, candidates: string[], restoring = false) {
    const pair = await importSeed(seed);
    const account = await checkBindingAcrossCandidates(candidates, pair.key, pair.privateKey, id);
    await saveSigner(pair.key, pair.privateKey, seed);
    if (!candidateAccountServers().includes(account.server)) throw Error(chrome.i18n.getMessage("accountVerifyServer"));
    if (!restoring && id !== (Config.config.userID || "")) return;
    Config.local.signingAccount = account;
    if ((Config.config.userID || "") !== id) Config.config.userID = id || null;
    Config.local.legacyAccountSelected = false;
}

/**
 * Ensures an Ed25519 signing key exists in IndexedDB for signed write failover
 * even when initial startup verification was offline, without ever exposing legacy userID.
 */
export async function resolveSigningKeyForRequest(): Promise<string | null> {
    await Config.ready;
    if (Config.local?.legacyAccountSelected) return null;
    const current = Config.local?.signingAccount;
    if (current?.key) {
        try {
            await storedSigner(current.key);
            return current.key;
        } catch {
            // Fall through to re-derive if legacy userID is available.
        }
    }
    const id = Config.config?.userID || "";
    if (!id) return null;
    const seed = await legacySeed(id);
    const pair = await importSeed(seed);
    await saveSigner(pair.key, pair.privateKey, seed);
    return pair.key;
}

export async function generateNewAccount(preferredActiveServer?: string) {
    const seed = generateRandomSeed();
    const pair = await importSeed(seed);
    const unboundUser = await getHash("BSB/decentration/account/v1\0" + pair.key, 1);
    await navigator.locks.request("bsb-account", async () => {
        await saveSigner(pair.key, pair.privateKey, seed);
        const candidates = candidateAccountServers(preferredActiveServer);
        let verifiedServer = candidates[0] || accountServer();
        let resolvedUser: string = unboundUser;
        try {
            const verified = await checkBindingAcrossCandidates(candidates, pair.key, pair.privateKey, "");
            verifiedServer = verified.server;
            resolvedUser = verified.user;
        } catch {
            // Offline or unreachable servers still allow immediate local activation of a fresh keypair.
        }
        Config.config.userID = null;
        Config.local.legacyAccountSelected = false;
        Config.local.signingAccount = {
            key: pair.key,
            user: resolvedUser,
            server: verifiedServer,
            migrationMissing: false,
        };
    });
    return { key: pair.key, privateKey: seed, user: Config.local.signingAccount?.user || unboundUser };
}

export async function restoreCredentials(privateKey: string, userID: string, preferredActiveServer?: string) {
    const id = userID.trim(),
        seed = privateKey.trim().toLowerCase();
    if (!seed && !id) throw Error(chrome.i18n.getMessage("accountSeedInvalid"));
    const derived = id && (await legacySeed(id));
    if (derived && seed && derived !== seed) throw Error(chrome.i18n.getMessage("accountCredentialMismatch"));
    const candidates = candidateAccountServers(preferredActiveServer);
    await navigator.locks.request("bsb-account", () => activate(seed || derived, id, candidates, true));
}

// A website may only activate the key explicitly confirmed in the isolated bridge.
export async function importWebAccount(seed: string, publicKey: string, previousKey: string, expectedUser: string) {
    await Config.ready;
    const pair = await importSeed(seed);
    if (pair.key !== publicKey) throw Error("网页账户与确认的公钥不一致");
    await navigator.locks.request("bsb-account", async () => {
        const previous = Config.local.signingAccount;
        const legacy = Config.config.userID;
        if ((previous?.key || "") !== previousKey) throw Error("扩展账户已切换，请重新确认");
        const account = await checkBindingAcrossCandidates(candidateAccountServers(), pair.key, pair.privateKey, "");
        if (account.user !== expectedUser) throw Error("当前节点与网页账户身份不一致");
        const clearLegacy = legacy && (await legacySeed(legacy)) !== seed;
        if (
            Config.local.signingAccount?.key !== previous?.key ||
            Config.config.userID !== legacy ||
            !candidateAccountServers().includes(account.server)
        )
            throw Error("账户或服务器已切换，请重新确认");
        await saveSigner(pair.key, pair.privateKey, seed);
        if (clearLegacy) Config.config.userID = null;
        Config.local.signingAccount = account;
        Config.local.legacyAccountSelected = false;
    });
}

export async function verifyCurrentAccount(force = false, preferredActiveServer?: string) {
    await Config.ready;
    await navigator.locks.request("bsb-account", async () => {
        const id = Config.config.userID || "";
        const candidates = candidateAccountServers(preferredActiveServer);
        const targetPrimary = candidates[0] || accountServer();
        const current = Config.local.signingAccount;
        if (!current) {
            if (id && (force || !Config.local.legacyAccountSelected)) {
                await activate(await legacySeed(id), id, candidates);
            }
            return;
        }
        const currentStillConfigured = candidates.includes(normalizeServerAddress(current.server));
        const shouldRetryPrimary = preferredActiveServer
            ? normalizeServerAddress(current.server) !== normalizeServerAddress(preferredActiveServer)
            : normalizeServerAddress(current.server) !== targetPrimary;
        if (
            !force &&
            currentStillConfigured &&
            !shouldRetryPrimary &&
            !(current.migrationMissing && targetPrimary === automaticMigrationServer)
        ) {
            return;
        }
        let signer: CryptoKey;
        try {
            signer = await storedSigner(current.key);
        } catch (err) {
            if (!id) throw err;
            const derived = await legacySeed(id);
            const pair = await importSeed(derived);
            if (pair.key !== current.key) throw err;
            await saveSigner(pair.key, pair.privateKey, derived);
            signer = pair.privateKey;
        }
        const account = await checkBindingAcrossCandidates(candidates, current.key, signer, id);
        if (
            candidateAccountServers().includes(account.server) &&
            current.key === Config.local.signingAccount?.key &&
            id === (Config.config.userID || "")
        ) {
            Config.local.signingAccount = account;
        }
    });
}

export async function migrateLegacyAccount(server: string, key: string) {
    const normalizedServer = normalizeServerAddress(server);
    await navigator.locks.request("bsb-account", async () => {
        const id = Config.config.userID;
        const isCurrent = () =>
            candidateAccountServers().includes(normalizedServer) &&
            normalizeServerAddress(Config.local.signingAccount?.server || "") === normalizedServer &&
            Config.local.signingAccount?.key === key &&
            Config.config.userID === id;
        if (!id || !isCurrent() || !Config.local.signingAccount.migrationMissing)
            throw Error(chrome.i18n.getMessage("accountCredentialMismatch"));
        // Recheck in case a trusted peer synchronized the binding since the prompt was shown.
        const binding = await checkBinding(normalizedServer, key, await storedSigner(key), id, isCurrent);
        if (isCurrent()) Config.local.signingAccount = { ...binding, server: normalizedServer };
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
