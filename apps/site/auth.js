import { reactive } from "vue";
import { apiOrigin, apiUrl } from "./api";
import { buildRequestAuthHeader, deriveAccountId, deriveLegacyKey, importSeedHex } from "./federationKey";

const PAGE_TO_EXT = "bsb-webapp-to-ext";
const EXT_TO_PAGE = "bsb-ext-to-webapp";
const AUTOCONNECT_KEY = "bsb_ext_autoconnect";
const FALLBACK_WRITE_ORIGIN = "https://bsb.wuyuan.dev";

export const authState = reactive({
    verified: null,
    extensionDetected: false,
    extensionState: null,
    connecting: false,
});

const pendingRequests = new Map();
let reqCounter = 0;
let initialized = false;
const verifiedKeysOnOrigin = new Set();

function isAutoConnectEnabled() {
    try {
        return localStorage.getItem(AUTOCONNECT_KEY) !== "0";
    } catch {
        return true;
    }
}

function setAutoConnectEnabled(enabled) {
    try {
        localStorage.setItem(AUTOCONNECT_KEY, enabled ? "1" : "0");
    } catch {
        // Ignore storage errors in private mode
    }
}

export function requestExtension(action, extra = {}, timeoutMs = 1600) {
    return new Promise((resolve) => {
        const id = `bsb_${Date.now()}_${++reqCounter}`;
        const timer = setTimeout(() => {
            pendingRequests.delete(id);
            resolve(null);
        }, timeoutMs);
        pendingRequests.set(id, { resolve, timer });
        window.postMessage({ channel: PAGE_TO_EXT, id, action, ...extra }, window.location.origin);
    });
}

async function fetchPublicUsername(publicUserID) {
    if (!publicUserID) return "";
    try {
        const params = new URLSearchParams({
            publicUserID,
            values: JSON.stringify(["userName"]),
        });
        const res = await fetch(apiUrl("/api/userInfo?" + params), { cache: "no-store" });
        if (!res.ok) return "";
        const data = await res.json();
        return typeof data?.userName === "string" ? data.userName : "";
    } catch {
        return "";
    }
}

async function ensureExtensionRegisteredOnApiOrigin(publicKey) {
    const cacheKey = `${apiOrigin}:${publicKey}`;
    if (verifiedKeysOnOrigin.has(cacheKey)) return null;
    try {
        const signed = await requestExtension("signRequest", {
            targetOrigin: apiOrigin,
            method: "POST",
            path: "/api/federation/auth",
            body: {},
        });
        if (!signed?.ok || !signed.authHeader) return null;
        const res = await fetch(apiUrl("/api/federation/auth"), {
            method: "POST",
            redirect: "error",
            cache: "no-store",
            headers: { "Content-Type": "application/json", "X-BSB-Auth": signed.authHeader },
            body: "{}",
        });
        if (!res.ok) return null;
        const data = await res.json();
        if (data?.key === publicKey) {
            verifiedKeysOnOrigin.add(cacheKey);
            return data.user || null;
        }
    } catch {
        // Non-fatal if current apiOrigin does not expose /api/federation/auth
    }
    return null;
}

async function applyExtensionPayload(payload, explicitConnect = false) {
    if (!payload?.ok) return null;
    authState.extensionDetected = true;
    authState.extensionState = payload;

    if (!payload.connected || !payload.publicKey) {
        if (authState.verified?.source === "extension") {
            authState.verified = null;
        }
        return null;
    }

    const nativeUser = await deriveAccountId(payload.publicKey);
    if (!explicitConnect && !isAutoConnectEnabled()) {
        return null;
    }

    const previous = authState.verified;
    if (previous?.source === "key") {
        // Keep manual private-key session unless user switches to extension
        return previous;
    }

    const sameKey = previous?.source === "extension" && previous.pair.key === payload.publicKey;
    const session = {
        source: "extension",
        user: (sameKey && previous.user) || payload.publicUserID || nativeUser,
        nativeUser,
        username: sameKey ? previous.username : "",
        activeServer: payload.activeServer || apiOrigin,
        pair: { key: payload.publicKey },
    };
    authState.verified = session;

    // Resolve canonical federation user ID & public username asynchronously
    void (async () => {
        const canonicalUser = await ensureExtensionRegisteredOnApiOrigin(payload.publicKey);
        const resolvedUser = canonicalUser || payload.publicUserID || nativeUser;
        const name = await fetchPublicUsername(resolvedUser);
        if (authState.verified?.source === "extension" && authState.verified.pair.key === payload.publicKey) {
            if (resolvedUser) authState.verified.user = resolvedUser;
            if (name) authState.verified.username = name;
        }
    })();

    return session;
}

export async function syncExtensionSession(explicitConnect = false) {
    if (explicitConnect) {
        setAutoConnectEnabled(true);
    } else if (!isAutoConnectEnabled()) {
        const probe = await requestExtension("getAuthState", { connect: false });
        if (probe?.ok) {
            authState.extensionDetected = true;
            authState.extensionState = probe;
        }
        return null;
    }

    authState.connecting = true;
    try {
        const payload = await requestExtension("getAuthState", { connect: explicitConnect }, explicitConnect ? 4000 : 1600);
        if (!payload) return null;
        if (!payload.ok) {
            if (explicitConnect) throw Error(payload.error || "浏览器扩展连接失败");
            return null;
        }
        if (explicitConnect && (!payload.connected || !payload.publicKey)) {
            throw Error("浏览器扩展当前无可用签名密钥，请先在扩展设置中初始化或导入账户");
        }
        return await applyExtensionPayload(payload, explicitConnect);
    } finally {
        authState.connecting = false;
    }
}

export function initExtensionAuth() {
    if (initialized) return;
    initialized = true;

    window.addEventListener("message", (event) => {
        if (event.source !== window || event.origin !== window.location.origin) return;
        const data = event.data;
        if (!data || typeof data !== "object" || data.channel !== EXT_TO_PAGE) return;

        if (data.id && pendingRequests.has(data.id)) {
            const entry = pendingRequests.get(data.id);
            clearTimeout(entry.timer);
            pendingRequests.delete(data.id);
            entry.resolve(data.payload ?? { ok: true });
            return;
        }

        if (data.type === "ready") {
            authState.extensionDetected = true;
            if (!authState.verified) {
                void syncExtensionSession(false);
            }
            return;
        }

        if (data.type === "authStateChanged" && data.payload) {
            authState.extensionDetected = true;
            authState.extensionState = data.payload;
            if (authState.verified?.source === "extension" || (!authState.verified && isAutoConnectEnabled())) {
                void applyExtensionPayload(data.payload);
            }
        }
    });

    void syncExtensionSession(false);
}

export async function loginWithSeedHex(seedHex) {
    const pair = await importSeedHex(seedHex);
    const authHeader = await buildRequestAuthHeader(pair, apiOrigin, "POST", "/api/federation/auth", {});
    const response = await fetch(apiUrl("/api/federation/auth"), {
        method: "POST",
        redirect: "error",
        cache: "no-store",
        headers: { "Content-Type": "application/json", "X-BSB-Auth": authHeader },
        body: "{}",
    });
    if (response.status === 404) {
        throw Error(`${apiOrigin} 未启用联邦账户认证接口（HTTP 404）。`);
    }
    if (!response.ok) throw Error(`密钥验证失败（HTTP ${response.status}）`);
    const data = await response.json();
    if (data.key !== pair.key) throw Error("节点返回的公钥与本地私钥不匹配。");

    const [username, nativeUser] = await Promise.all([fetchPublicUsername(data.user), deriveAccountId(pair.key)]);
    const session = {
        source: "key",
        user: data.user,
        nativeUser,
        username,
        pair: { key: pair.key, privateKey: pair.privateKey },
    };
    authState.verified = session;
    return session;
}

export async function migrateLegacySecret(legacySecret) {
    const { key, privateKey, seedHex } = await deriveLegacyKey(legacySecret);
    const response = await fetch(apiUrl("/api/federation/auth"), {
        method: "POST",
        redirect: "error",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ s: legacySecret }),
    });
    if (response.status === 404) {
        throw Error(`${apiOrigin} 未启用账户迁移接口（HTTP 404）。`);
    }
    if (!response.ok) throw Error(`迁移失败（HTTP ${response.status}）`);
    const data = await response.json();
    if (data.key !== key) throw Error("节点返回的公钥与本地派生结果不一致。");

    const [username, nativeUser] = await Promise.all([fetchPublicUsername(data.user), deriveAccountId(key)]);
    const session = {
        source: "key",
        user: data.user,
        nativeUser,
        username,
        pair: { key, privateKey },
    };
    authState.verified = session;
    return { session, migratedKeys: { key, seedHex } };
}

export function logoutAuthSession() {
    if (authState.verified?.source === "extension") {
        setAutoConnectEnabled(false);
    }
    authState.verified = null;
}

export async function refreshVerifiedUsername(explicitName) {
    if (!authState.verified) return;
    if (typeof explicitName === "string" && explicitName.trim()) {
        authState.verified.username = explicitName.trim();
        return;
    }
    const fetched = await fetchPublicUsername(authState.verified.user);
    if (fetched && authState.verified) {
        authState.verified.username = fetched;
    }
}

async function buildAuthHeaderForOrigin(targetOrigin, path, body) {
    const current = authState.verified;
    if (!current) throw Error("请先登录账户");

    if (current.source === "extension") {
        const signed = await requestExtension(
            "signRequest",
            {
                targetOrigin,
                method: "POST",
                path,
                body,
            },
            4000,
        );
        if (!signed) throw Error("未能连接到浏览器扩展，请确认扩展处于启用状态");
        if (!signed.ok || !signed.authHeader) {
            throw Error(signed.error || "扩展签名失败");
        }
        return signed.authHeader;
    }

    if (!current.pair?.privateKey) {
        throw Error("当前会话缺少签名密钥，请重新登录");
    }
    return buildRequestAuthHeader(current.pair, targetOrigin, "POST", path, body);
}

export async function signedPost(path, body = {}, preferredOrigin = apiOrigin) {
    let origin;
    try {
        origin = new URL(preferredOrigin || apiOrigin).origin;
    } catch {
        origin = apiOrigin;
    }

    const executeOn = async (targetOrigin) => {
        const authHeader = await buildAuthHeaderForOrigin(targetOrigin, path, body);
        return fetch(new URL(path, targetOrigin).href, {
            method: "POST",
            redirect: "error",
            cache: "no-store",
            headers: {
                "Content-Type": "application/json",
                "X-BSB-Auth": authHeader,
            },
            body: JSON.stringify(body),
        });
    };

    let response = await executeOn(origin);
    if (response.status === 405) {
        const fallback = authState.extensionState?.activeServer || FALLBACK_WRITE_ORIGIN;
        let fallbackOrigin = "";
        try {
            fallbackOrigin = new URL(fallback).origin;
        } catch {
            fallbackOrigin = "";
        }
        if (fallbackOrigin && fallbackOrigin !== origin) {
            response = await executeOn(fallbackOrigin);
        }
    }
    return response;
}
