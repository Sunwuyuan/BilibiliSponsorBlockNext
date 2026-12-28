/**
 * Isolated-world bridge between the BilibiliSponsorBlock Webapp and Browser Extension.
 * Never exposes private keys or legacy secret userIDs to page scripts; only relays
 * public identity state and request-bound X-BSB-Auth signatures for whitelisted endpoints.
 */

const PAGE_TO_EXT = "bsb-webapp-to-ext";
const EXT_TO_PAGE = "bsb-ext-to-webapp";
const WATCHED_STORAGE_KEYS = new Set([
    "signingAccount",
    "accountSeed",
    "userID",
    "legacyAccountSelected",
    "serverPreferences",
]);

function postToWebapp(payload: Record<string, unknown>): void {
    window.postMessage({ channel: EXT_TO_PAGE, ...payload }, window.location.origin);
}

function queryBackground(message: Record<string, unknown>): Promise<unknown> {
    return new Promise((resolve) => {
        try {
            chrome.runtime.sendMessage(message, (response) => {
                if (chrome.runtime.lastError) {
                    resolve({ ok: false, error: chrome.runtime.lastError.message || "扩展后台未就绪" });
                    return;
                }
                resolve(response ?? { ok: false, error: "扩展未返回响应" });
            });
        } catch (err) {
            resolve({ ok: false, error: (err as Error)?.message || "扩展连接已断开" });
        }
    });
}

// One-use wrapping key keeps the seed out of window messages, page storage and URLs.
let pendingImport: { key: CryptoKey; publicKey: string; previousKey: string; expires: number } | null = null;
async function accountTransfer(action: string, data: Record<string, unknown>) {
    if (window.top !== window || location.origin !== "https://bsb.wuyuan.dev")
        return { ok: false, error: "请从官网导入账户" };
    if (action === "prepareImport") {
        const publicKey = data.publicKey;
        if (!navigator.userActivation.isActive || typeof publicKey !== "string" || !/^[a-f0-9]{64}$/.test(publicKey))
            return { ok: false, error: "请点击写入扩展按钮重试" };
        pendingImport = null;
        const previousKey = await new Promise<string>((resolve, reject) => {
            chrome.storage.local.get("signingAccount", (stored) => {
                if (chrome.runtime.lastError) return reject(Error("storage"));
                resolve((stored.signingAccount as { key?: string })?.key || "");
            });
        });
        const current = previousKey ? `当前扩展公钥：${previousKey}\n` : "";
        if (
            !window.confirm(
                `将此账户保存到小电视空降助手扩展？\n${current}网页公钥：${publicKey}\n\n这会切换扩展用于提交和投票的账户。请先备份原账户。\n\n扩展默认将私钥免密备份到浏览器同步存储。可在「备份与恢复」中设置密码或关闭自动备份。`,
            )
        )
            return { ok: false, error: "已取消写入" };
        const pair = await crypto.subtle.generateKey(
            { name: "RSA-OAEP", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
            false,
            ["encrypt", "decrypt"],
        );
        pendingImport = { key: pair.privateKey, publicKey, previousKey, expires: Date.now() + 15000 };
        setTimeout(() => {
            if (pendingImport?.key === pair.privateKey) pendingImport = null;
        }, 15000);
        return { ok: true, wrappingKey: await crypto.subtle.exportKey("jwk", pair.publicKey) };
    }
    const ticket = pendingImport;
    pendingImport = null;
    if (
        !ticket ||
        ticket.expires < Date.now() ||
        !(data.ciphertext instanceof ArrayBuffer) ||
        data.ciphertext.byteLength !== 256
    )
        return { ok: false, error: "请重新确认账户" };
    const bytes = await crypto.subtle.decrypt({ name: "RSA-OAEP" }, ticket.key, data.ciphertext);
    return queryBackground({
        message: "webappImportAccount",
        seed: new TextDecoder().decode(bytes),
        publicKey: ticket.publicKey,
        previousKey: ticket.previousKey,
        user: data.user,
    });
}

// Only an explicit login in this top-level document enables unattended GET refreshes.
let adminKey = "";
function signAdmin(data: Record<string, unknown>) {
    const key = data.publicKey;
    if (
        window.top !== window ||
        !/^\/(?:federation\/)?admin\/?$/.test(location.pathname) ||
        typeof key !== "string" ||
        !/^[a-f0-9]{64}$/.test(key)
    ) {
        return { ok: false, error: "请在节点管理页面登录" };
    }
    if (data.login === true && data.method === "GET" && navigator.userActivation.isActive) adminKey = key;
    if (adminKey !== key || (data.method !== "GET" && !navigator.userActivation.isActive)) {
        return { ok: false, error: "请重新点击登录或管理操作" };
    }
    return queryBackground({
        message: "webappAdminSign",
        publicKey: key,
        targetOrigin: data.targetOrigin,
        path: data.path,
        method: data.method,
        body: data.body,
    });
}
window.addEventListener("pagehide", () => {
    adminKey = "";
});

window.addEventListener("message", (event: MessageEvent) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const data = event.data;
    if (!data || typeof data !== "object" || data.channel !== PAGE_TO_EXT) return;

    const id = typeof data.id === "string" ? data.id : "";
    const action = data.action;

    if (action === "endAdminSession") {
        adminKey = "";
        postToWebapp({ id, type: "response", payload: { ok: true } });
        return;
    }
    if (action === "signAdminRequest") {
        void Promise.resolve(signAdmin(data)).then((payload) => postToWebapp({ id, type: "response", payload }));
        return;
    }

    if (action === "prepareImport" || action === "finishImport") {
        void accountTransfer(action, data)
            .catch(() => ({ ok: false, error: "账户传输失败，请重试" }))
            .then((payload) => postToWebapp({ id, type: "response", payload }));
        return;
    }

    if (action === "ping") {
        postToWebapp({ id, type: "pong" });
        return;
    }

    if (action === "getAuthState") {
        void queryBackground({
            message: "webappGetAuthState",
            connect: Boolean(data.connect),
        }).then((result) => {
            postToWebapp({ id, type: "response", payload: result });
        });
        return;
    }

    if (action === "signRequest") {
        void queryBackground({
            message: "webappSignRequest",
            targetOrigin: data.targetOrigin,
            method: data.method,
            path: data.path,
            body: data.body,
        }).then((result) => {
            postToWebapp({ id, type: "response", payload: result });
        });
    }
});

chrome.storage?.onChanged?.addListener((changes) => {
    const relevant = Object.keys(changes).some((key) => WATCHED_STORAGE_KEYS.has(key));
    if (!relevant) return;
    void queryBackground({ message: "webappGetAuthState", connect: false }).then((result) => {
        if ((result as { publicKey?: string })?.publicKey !== adminKey) adminKey = "";
        postToWebapp({ type: "authStateChanged", payload: result });
    });
});

// Announce readiness immediately and again on DOMContentLoaded so SPA scripts never miss discovery.
postToWebapp({ type: "ready" });
if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => postToWebapp({ type: "ready" }), { once: true });
}
