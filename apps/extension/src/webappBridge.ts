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

window.addEventListener("message", (event: MessageEvent) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const data = event.data;
    if (!data || typeof data !== "object" || data.channel !== PAGE_TO_EXT) return;

    const id = typeof data.id === "string" ? data.id : "";
    const action = data.action;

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
        postToWebapp({ type: "authStateChanged", payload: result });
    });
});

// Announce readiness immediately and again on DOMContentLoaded so SPA scripts never miss discovery.
postToWebapp({ type: "ready" });
if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => postToWebapp({ type: "ready" }), { once: true });
}
