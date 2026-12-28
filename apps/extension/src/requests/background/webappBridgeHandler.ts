import Config from "../../config";
import { normalizeServerAddress } from "../../config/serverConfig";
import { getEffectiveServers, getOfficialServers } from "../../config/serverPreferences";
import {
    accountServer,
    generateNewAccount,
    importWebAccount,
    resolveSigningKeyForRequest,
    verifyCurrentAccount,
} from "../accountCredentials";
import { buildSignedAuthHeader, isSecureSigningOrigin, storedSigner } from "../accountKey";
import { serverRouter } from "../background-request-proxy";
import { currentPublicUserID } from "../user";

export const ALLOWED_WEBAPP_SIGN_PATH = /^\/api\/(?:voteOnSponsorTime|votePort|setUsername|federation\/auth)(?:\?|$)/;

const STATIC_WEBAPP_ORIGIN = "https://bsb.wuyuan.dev";
const DYNAMIC_BRIDGE_SCRIPT_ID = "bsb-webapp-bridge-mirrors";

export function isAllowedWebappOrigin(senderUrl?: string): boolean {
    if (!senderUrl) return false;
    let parsed: URL;
    try {
        parsed = new URL(senderUrl);
    } catch {
        return false;
    }

    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        return false;
    }

    if (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]") {
        return true;
    }

    const origin = normalizeServerAddress(parsed.origin);
    if (origin === STATIC_WEBAPP_ORIGIN) return true;

    const effective = getEffectiveServers();
    const official = getOfficialServers();
    const configured = new Set(
        [effective.primary, ...effective.mirrors, ...(official.nodes || []).map((n) => n.address)]
            .filter(Boolean)
            .map(normalizeServerAddress),
    );
    return configured.has(origin);
}

function isAccountSite(url?: string): boolean {
    return isAllowedWebappOrigin(url) && new URL(url).origin === STATIC_WEBAPP_ORIGIN;
}

export async function handleWebappImport(
    sender: chrome.runtime.MessageSender,
    request: { seed: string; publicKey: string; previousKey: string; user: string },
) {
    if (!sender.tab || sender.frameId !== 0 || !isAccountSite(sender.url) || !/^[a-f0-9]{64}$/.test(request.seed)) {
        return { ok: false, error: "仅支持从官网导入账户" };
    }
    await importWebAccount(request.seed, request.publicKey, request.previousKey, request.user);
    return { ok: true, publicKey: request.publicKey };
}

export interface WebappAuthStateResult {
    ok: boolean;
    connected?: boolean;
    supportsAccountImport?: boolean;
    supportsActivity?: boolean;
    supportsAdmin?: boolean;
    authMode?: "ed25519" | "legacy";
    publicKey?: string;
    publicUserID?: string;
    activeServer?: string;
    version?: string;
    error?: string;
}

export async function handleWebappGetAuthState(
    senderUrl: string | undefined,
    connect: boolean,
): Promise<WebappAuthStateResult> {
    await Config.ready;
    if (!isAllowedWebappOrigin(senderUrl)) {
        return { ok: false, error: "当前站点未包含在扩展允许连接的服务器列表中" };
    }

    if (connect && Config.local?.legacyAccountSelected) {
        Config.local.legacyAccountSelected = false;
    }

    const status = await serverRouter.getStatus();
    const activeServer = status.activeAddress || accountServer();

    let signingKey = await resolveSigningKeyForRequest();
    if (connect && !signingKey) {
        const created = await generateNewAccount(activeServer).catch(() => null);
        signingKey = created?.key || null;
    }

    if (connect && signingKey && !Config.local?.signingAccount) {
        await verifyCurrentAccount(false, activeServer).catch(() => undefined);
    }

    const publicUserID = signingKey ? await currentPublicUserID() : "";

    return {
        ok: true,
        connected: Boolean(signingKey),
        supportsAccountImport: isAccountSite(senderUrl),
        supportsActivity: isAccountSite(senderUrl),
        supportsAdmin: true,
        authMode: signingKey ? "ed25519" : "legacy",
        publicKey: signingKey || "",
        publicUserID,
        activeServer,
        version: chrome.runtime?.getManifest?.()?.version || "",
    };
}

export interface WebappSignRequestPayload {
    targetOrigin?: string;
    method?: string;
    path?: string;
    body?: unknown;
}

export interface WebappSignRequestResult {
    ok: boolean;
    authHeader?: string;
    publicKey?: string;
    error?: string;
}

// Administrative signatures have a separate bridge entry point. A configured
// mirror must never be able to request a signature for a different node.
export async function handleWebappAdminSign(
    sender: chrome.runtime.MessageSender,
    req: WebappSignRequestPayload & { publicKey: string },
): Promise<WebappSignRequestResult> {
    await Config.ready;
    if (!sender.tab || sender.frameId !== 0 || !isAllowedWebappOrigin(sender.url))
        return { ok: false, error: "仅允许已授权节点的顶层页面管理节点" };
    const origin = new URL(sender.url).origin;
    if (origin !== req.targetOrigin || !isSecureSigningOrigin(origin))
        return { ok: false, error: "仅可管理当前站点的节点" };
    const path = req.path;
    const valid =
        req.method === "GET"
            ? /^\/api\/federation\/admin(?:\?[^#\s]*)?$/
            : /^\/api\/federation\/admin\/(?:sync|peers|permissions|update)(?:\?[^#\s]*)?$/;
    if (!["GET", "POST"].includes(req.method) || typeof path !== "string" || !valid.test(path))
        return { ok: false, error: "无效的节点管理请求" };
    const key = await resolveSigningKeyForRequest();
    if (!key || key !== req.publicKey) return { ok: false, error: "扩展账户已切换，请重新登录" };
    const body = req.method === "GET" ? {} : JSON.parse(JSON.stringify(req.body ?? {}));
    const authHeader = await buildSignedAuthHeader(
        new URL(path, origin),
        req.method,
        body,
        key,
        await storedSigner(key),
    );
    return { ok: true, authHeader, publicKey: key };
}

export async function handleWebappSignRequest(
    senderUrl: string | undefined,
    req: WebappSignRequestPayload,
): Promise<WebappSignRequestResult> {
    await Config.ready;
    if (!isAllowedWebappOrigin(senderUrl)) {
        return { ok: false, error: "当前站点未获授权调用扩展签名" };
    }

    if (String(req?.method || "").toUpperCase() !== "POST") {
        return { ok: false, error: "仅支持对 POST 变更请求进行签名" };
    }

    const rawTarget = typeof req?.targetOrigin === "string" ? req.targetOrigin.trim() : "";
    if (!rawTarget || !isSecureSigningOrigin(rawTarget)) {
        return { ok: false, error: "目标节点必须使用 HTTPS 或本地回环地址" };
    }

    const path = typeof req?.path === "string" ? req.path.trim() : "";
    const activity = /^\/api\/myActivity\?kind=(submissions|votes|categories|ports|portVotes)&page=[1-9]\d{0,5}$/.test(
        path,
    );
    if (
        activity
            ? !isAccountSite(senderUrl) || rawTarget !== STATIC_WEBAPP_ORIGIN
            : !ALLOWED_WEBAPP_SIGN_PATH.test(path)
    ) {
        return { ok: false, error: "该接口不在网页端允许的签名操作范围内" };
    }

    const signingKey = await resolveSigningKeyForRequest();
    if (!signingKey) {
        return { ok: false, error: "扩展当前未启用 Ed25519 公钥签名账户，请在扩展设置或点击连接扩展启用" };
    }

    let targetUrl: URL;
    try {
        const normalizedOrigin = new URL(rawTarget).origin;
        targetUrl = new URL(path, normalizedOrigin);
        if (targetUrl.origin !== normalizedOrigin) {
            return { ok: false, error: "请求路径非法" };
        }
    } catch {
        return { ok: false, error: "目标服务器地址无效" };
    }

    const privateKey = await storedSigner(signingKey);
    const cleanBody = req?.body ? JSON.parse(JSON.stringify(req.body)) : {};
    const authHeader = await buildSignedAuthHeader(targetUrl, "POST", cleanBody, signingKey, privateKey);
    return {
        ok: true,
        authHeader,
        publicKey: signingKey,
    };
}

export async function syncDynamicWebappBridgeScripts(): Promise<void> {
    if (
        chrome.runtime?.getManifest?.()?.manifest_version !== 3 ||
        !chrome.scripting?.getRegisteredContentScripts ||
        !chrome.permissions?.contains
    ) {
        return;
    }

    await Config.ready;
    const effective = getEffectiveServers();
    const candidates = [...new Set([effective.primary, ...effective.mirrors].map(normalizeServerAddress))].filter(
        (origin) => origin.startsWith("https://") && origin !== STATIC_WEBAPP_ORIGIN,
    );

    const grantedPatterns: string[] = [];
    for (const origin of candidates) {
        const pattern = `${origin}/*`;
        const permitted = await new Promise<boolean>((resolve) => {
            chrome.permissions.contains({ origins: [pattern] }, (ok) => resolve(Boolean(ok)));
        }).catch(() => false);
        if (permitted) grantedPatterns.push(pattern);
    }

    const existing = await chrome.scripting
        .getRegisteredContentScripts({ ids: [DYNAMIC_BRIDGE_SCRIPT_ID] })
        .catch(() => []);

    if (grantedPatterns.length === 0) {
        if (existing.length > 0) {
            await chrome.scripting.unregisterContentScripts({ ids: [DYNAMIC_BRIDGE_SCRIPT_ID] }).catch(() => undefined);
        }
        return;
    }

    const script: chrome.scripting.RegisteredContentScript = {
        id: DYNAMIC_BRIDGE_SCRIPT_ID,
        js: ["js/webappBridge.js"],
        matches: grantedPatterns,
        allFrames: false,
        runAt: "document_start",
        world: "ISOLATED",
        persistAcrossSessions: true,
    };

    if (existing.length > 0) {
        await chrome.scripting.updateContentScripts([script]).catch(() => undefined);
    } else {
        await chrome.scripting.registerContentScripts([script]).catch(() => undefined);
    }
}
