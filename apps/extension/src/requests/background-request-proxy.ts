import * as CompileConfig from "../../config.json";
import Config from "../config";
import { accountServer, resolveSigningKeyForRequest, verifyCurrentAccount } from "./accountCredentials";
import { buildSignedAuthHeader, storedSigner } from "./accountKey";
import { getEffectiveServers } from "../config/serverPreferences";
import { SERVER_ROUTER_STORAGE_KEY } from "../config/serverConfig";
import { readResponseText } from "./readResponseText";
import { objectToURI } from "../utils/";
import { ServerRouter } from "./serverRouter";
import type { ServerRouterState } from "./serverRouter";
import type { RequestClientOptions } from "./type/requestType";
import { FetchResponse } from "./type/requestType";

const SIGNED_WRITE_PATTERN = /^\/api\/(skipSegments|voteOnSponsorTime|setUsername|portVideo|votePort)(?:\?|$)/i;

function stripLegacyUserIdFromEndpoint(endpoint: string): string {
    const queryIndex = endpoint.indexOf("?");
    if (queryIndex < 0) return endpoint;
    const pathname = endpoint.slice(0, queryIndex);
    const params = new URLSearchParams(endpoint.slice(queryIndex + 1));
    params.delete("userID");
    const search = params.toString();
    return search ? `${pathname}?${search}` : pathname;
}

/** 后台 HTTP 传输：GET 数据编码为查询参数，其他方法使用 JSON 请求体。 */
export async function sendRealRequestToCustomServer(
    type: string,
    url: string,
    data: Record<string, unknown> | null = {},
    headers: Record<string, string> = {},
    signal?: AbortSignal,
    clientOptions: RequestClientOptions = {},
): Promise<FetchResponse> {
    if (type.toLowerCase() === "get") {
        url = objectToURI(url, data, true);

        data = null;
    }

    const requestHeaders: Record<string, string> = {
        ...headers,
    };
    let serializedBody: string | null = null;
    if (data) {
        requestHeaders["Content-Type"] = "application/json";
        serializedBody = JSON.stringify(data);
    }
    if (clientOptions.signAccountKey) {
        const targetUrl = new URL(url);
        const signer = await storedSigner(clientOptions.signAccountKey);
        const parsedBody = serializedBody ? JSON.parse(serializedBody) : {};
        requestHeaders["Content-Type"] = "application/json";
        requestHeaders["X-BSB-Auth"] = await buildSignedAuthHeader(
            targetUrl,
            type,
            parsedBody,
            clientOptions.signAccountKey,
            signer,
        );
        if (!serializedBody) {
            serializedBody = "{}";
        }
    }
    if (Object.keys(headers).length > 0 || clientOptions.signAccountKey) {
        requestHeaders["X-EXT-VERSION"] = chrome.runtime.getManifest().version;
    }

    const response = await fetch(url, {
        method: type,
        headers: requestHeaders,
        redirect: clientOptions.signAccountKey ? "error" : "follow",
        cache: clientOptions.signAccountKey ? "no-store" : undefined,
        body: serializedBody,
        signal,
    });

    const retryAfter = response.headers.get("Retry-After");
    const retryHeader = retryAfter ? { retryAfter } : {};
    let responseText: string;
    if (clientOptions.maxResponseBytes !== undefined) {
        try {
            responseText = await readResponseText(response, clientOptions.maxResponseBytes);
        } catch (error) {
            if (signal?.aborted) throw error;
            // 保留已收到的 HTTP 状态；正文读取失败由路由的校验、重试和失败记录策略处理。
            return { responseText: "", status: response.status, ok: false, ...retryHeader };
        }
    } else {
        responseText = await response.text();
    }
    return { responseText, status: response.status, ok: response.ok, ...retryHeader };
}

async function getServerAddresses(): Promise<string[]> {
    await Config.ready;
    if (Config.config.testingServer) return [CompileConfig.testingServerAddress];

    const servers = getEffectiveServers();
    return [servers.primary, ...servers.mirrors];
}

export const serverRouter = new ServerRouter({
    getServerAddresses,
    executeRequest: (type, url, data, headers, signal, clientOptions) =>
        sendRealRequestToCustomServer(type, url, data, headers, signal, clientOptions),
    loadState: () =>
        new Promise((resolve) => {
            chrome.storage.local.get(SERVER_ROUTER_STORAGE_KEY, (items) => {
                resolve((items?.[SERVER_ROUTER_STORAGE_KEY] as ServerRouterState) ?? null);
            });
        }),
    saveState: (state) =>
        new Promise((resolve) => {
            chrome.storage.local.set({ [SERVER_ROUTER_STORAGE_KEY]: state }, resolve);
        }),
});

export async function callAPI(
    type: string,
    endpoint: string,
    extraRequestData: Record<string, unknown> = {},
    skipServerCache: boolean = false,
    headers: Record<string, string> = {},
    clientOptions: RequestClientOptions = {},
): Promise<FetchResponse> {
    if (skipServerCache) {
        headers = { ...headers };
        headers["X-SKIP-CACHE"] = "1";
        headers["cache-control"] = "no-cache";
    }

    await Config.ready;
    const normalizedType = type.toUpperCase();
    const signingKey = await resolveSigningKeyForRequest();
    if (signingKey && normalizedType === "POST" && SIGNED_WRITE_PATTERN.test(endpoint)) {
        const cleanEndpoint = stripLegacyUserIdFromEndpoint(endpoint);
        const cleanBody = { ...extraRequestData };
        delete cleanBody.userID;
        const result = await serverRouter.request("POST", cleanEndpoint, cleanBody, headers, {
            ...clientOptions,
            secureOriginOnly: true,
            signAccountKey: signingKey,
            retry: clientOptions.retry ?? "all",
        });
        const status = await serverRouter.getStatus();
        if (result.ok && Config.local?.signingAccount?.server !== status.activeAddress) {
            void verifyCurrentAccount(false, status.activeAddress).catch(() => undefined);
        }
        return result;
    }
    const carriesLegacySecret = Boolean(
        extraRequestData?.userID || headers.Authorization || /[?&]userID=/i.test(endpoint),
    );
    if (signingKey && carriesLegacySecret) {
        return { ok: false, status: 403, responseText: chrome.i18n.getMessage("accountLegacyOnly") };
    }
    if (carriesLegacySecret) {
        // Legacy secret mode: pin strictly to the configured primary server so raw userID never leaks to mirrors.
        return serverRouter.request(type, endpoint, extraRequestData, headers, {
            ...clientOptions,
            allowedAddresses: [accountServer()],
            retry: false,
        });
    }
    return serverRouter.request(type, endpoint, extraRequestData, headers, clientOptions);
}
