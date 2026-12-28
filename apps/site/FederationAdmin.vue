<script setup>
import ServerLink from "./ServerLink.vue";
import { apiOrigin, apiUrl } from "./api";
import { authState, requestExtension, syncExtensionSession } from "./auth";
import { computed, onMounted, onBeforeUnmount, ref, watch } from "vue";
import { mdiLogout, mdiMagnify, mdiPlus, mdiRefresh } from "@mdi/js";

const emit = defineEmits(["notice"]);
const extensionKey = computed(() => authState.extensionState?.publicKey || "");
const sessionKey = computed(() => authState.verified?.source === "extension" ? authState.verified.pair.key : "");
const state = ref(null),
    busy = ref(false),
    error = ref("");
const peer = ref(""),
    mode = ref("normal"),
    actor = ref(""),
    action = ref("submit");
const policies = { normal: "普通节点", trusted: "完全信任", blocked: "封禁节点" };
const search = ref(""),
    filter = ref("all"),
    peerDialog = ref(false);
const metrics = {
    all: "全部节点",
    synced: "已同步",
    behind: "追赶中",
    pending: "待握手",
    relay: "中继同步",
    error: "同步异常",
    blocked: "已封禁",
};

function selectStatus(status) {
    filter.value = status;
    search.value = "";
    request("", undefined, { peers: 1 });
}
function changeBan(p) {
    return request("/peers", { url: p.url, mode: p.mode === "blocked" ? "normal" : "blocked" });
}
const syncErrors = {
    "invalid node signature": "节点签名无效",
    "invalid directory signature": "目录签名无效",
    "invalid event signature": "事件签名无效",
    "invalid binding signature": "绑定签名无效",
    "invalid replica signature": "副本签名无效",
    "broken event chain": "事件链断裂",
    "head mismatch": "链头不一致",
    "height decreased": "对端高度回退",
    "unsupported version": "协议或事件格式不兼容，请检查服务端更新",
};
const actions = { submit: "提交片段与搬运关联", vote: "投票", name: "修改用户名" };
const choices = (labels) => Object.entries(labels).map(([value, title]) => ({ value, title }));

function peerStatusMeta(p) {
    if (p.blocked) {
        return {
            text: p.banReason ? "自动封禁 · " + (syncErrors[p.banReason] || p.banReason) : "已封禁",
            color: "error",
        };
    }
    if (p.pulling) return { text: "正在拉取", color: "info" };
    if (p.error) return { text: syncErrors[p.error] || "拉取失败，等待重试", color: "error" };
    if (p.relay) return { text: "中继同步", color: "info" };
    if (p.remoteHeight == null) return { text: "等待握手", color: "secondary" };
    if (p.height < p.remoteHeight) return { text: "追赶中", color: "warning" };
    if (state.value?.head && p.remoteHeadId == null) return { text: "高度一致（旧协议）", color: "secondary" };
    return { text: "已同步", color: "success" };
}

function logout() {
    filter.value = "all";
    search.value = "";
    peerDialog.value = false;
    refreshController?.abort();
    state.value = null;
    peer.value = actor.value = error.value = "";
    void requestExtension("endAdminSession");
    mode.value = "normal";
    action.value = "submit";
}

let timer, refreshController;
watch([extensionKey, sessionKey], () => {
    if (state.value || (refreshController && sessionKey.value !== extensionKey.value)) logout();
});
onMounted(() => {
    timer = setInterval(() => {
        if (state.value && !document.hidden) request("", undefined, {}, true);
    }, 5000);
});
onBeforeUnmount(() => {
    clearInterval(timer);
    logout();
});

async function request(path = "", body, updatedPage = {}, background = false) {
    if (busy.value || (background && refreshController)) return;
    refreshController?.abort();
    const controller = new AbortController();
    refreshController = controller;
    if (!background) busy.value = true;
    error.value = "";
    try {
        const key = extensionKey.value;
        if (!key || !authState.extensionState?.supportsAdmin) throw Error("请在新版扩展中启用签名账户后刷新页面。");
        if (apiOrigin !== location.origin) throw Error("请在节点自己的管理页面登录。");
        if (!state.value && sessionKey.value !== key) await syncExtensionSession(true);
        if (controller.signal.aborted) return;
        if (sessionKey.value !== key || extensionKey.value !== key) throw Error("扩展账户已变更，请重新登录。");
        const params = new URLSearchParams();
        params.set("filter", filter.value);
        params.set("q", (search.value || "").trim());
        for (const name of ["peers", "rules", "blocked"])
            params.set(name + "Page", updatedPage[name] || state.value?.pagination[name].page || 1);
        const target = "/api/federation/admin" + path + "?" + params;
        const method = body ? "POST" : "GET";
        const signed = await requestExtension("signAdminRequest", {
            targetOrigin: apiOrigin, publicKey: key, method, path: target, body: body || {}, login: !state.value,
        }, 5000);
        if (controller.signal.aborted) return;
        if (!signed?.ok || !signed.authHeader || signed.publicKey !== key || sessionKey.value !== key || extensionKey.value !== key) {
            logout();
            error.value = signed?.error || "扩展未能签名，请确认扩展已更新并重新登录。";
            return;
        }
        const res = await fetch(apiUrl(target), {
            method,
            cache: "no-store",
            redirect: "error",
            signal: controller.signal,
            headers: { "X-BSB-Auth": signed.authHeader, "Content-Type": "application/json" },
            body: body && JSON.stringify(body),
        });
        if (res.status === 401 || res.status === 403) {
            const failure = await res.json().catch(() => ({}));
            if (controller.signal.aborted) return;
            logout();
            error.value = failure.error === "admin_key_not_configured"
                ? "节点尚未配置有效的 BSB_FEDERATION_ADMIN_PUBLIC_KEY。"
                : "管理员签名验证失败，请核对当前扩展公钥和设备时间。";
            return;
        }
        if (res.status === 404) throw Error("当前服务端尚未启用联邦管理接口，请核查 BSB_FEDERATION_ORIGIN 配置。");
        if (!res.ok) throw Error(`管理请求失败（HTTP ${res.status}）`);
        const next = await res.json();
        if (controller.signal.aborted) return;
        state.value = next;
        if (body && path !== "/update") emit("notice", path === "/sync" ? "已触发节点事件拉取" : "节点策略已保存");
    } catch (e) {
        if (!controller.signal.aborted) error.value = e.message;
    } finally {
        if (refreshController === controller) refreshController = null;
        if (!background) busy.value = false;
    }
}

async function savePeer() {
    try {
        const url = new URL(peer.value.trim());
        if (url.protocol !== "https:" || url.port || url.href !== url.origin + "/" || url.origin === state.value.self) throw Error();
        peer.value = url.origin;
        await request("/peers", { url: url.origin, mode: mode.value });
        if (!error.value) peerDialog.value = false;
    } catch {
        error.value = "请输入远端节点的标准 HTTPS 根地址（例如 https://node.example.org）。";
    }
}

function openAddPeer() {
    peer.value = "";
    mode.value = "normal";
    error.value = "";
    peerDialog.value = true;
}

function editPeer(p) {
    peer.value = p.url;
    mode.value = p.mode;
    error.value = "";
    peerDialog.value = true;
}
</script>
<template>
    <section>
        <div class="page-header">
            <h1>节点管理</h1>
            <div v-if="state" class="d-flex align-center flex-wrap ga-2">
                <v-btn variant="outlined" size="small" :prepend-icon="mdiRefresh" :disabled="busy" @click="request()">刷新</v-btn>
                <v-btn variant="text" size="small" :prepend-icon="mdiLogout" :disabled="busy" @click="logout">退出</v-btn>
            </div>
        </div>

        <v-alert v-if="error && !peerDialog" type="error" role="alert" class="mb-4">{{ error }}</v-alert>

        <v-card v-if="!state" max-width="560" class="pa-5">
            <div class="text-subtitle-1 font-weight-bold mb-2">使用扩展账户管理节点</div>
            <p class="text-body-2 mb-3">{{ apiOrigin }} 将验证扩展签名。私钥由扩展保管。</p>
            <p v-if="!authState.extensionDetected" class="mb-3">请安装或启用浏览器扩展，然后刷新此页。</p>
            <p v-else-if="!authState.extensionState?.supportsAdmin" class="mb-3">请更新扩展后刷新此页。</p>
            <p v-else-if="!extensionKey" class="mb-3">请先在扩展中导入或启用管理员账户。</p>
            <template v-else>
                <div class="text-caption text-medium-emphasis">当前扩展公钥</div>
                <div class="mono-id mb-4">{{ extensionKey }}</div>
            </template>
            <v-btn color="primary" :loading="busy" :disabled="!extensionKey || !authState.extensionState?.supportsAdmin" @click="request()">
                {{ authState.verified?.source === 'key' ? '切换到扩展账户并登录' : '使用扩展签名登录' }}
            </v-btn>
        </v-card>

        <!-- Admin Dashboard -->
        <template v-else>
            <v-alert v-if="state.scanError" type="warning" class="mb-4">本地公开数据扫描异常，服务端将自动执行重试。</v-alert>

            <!-- Local Node & Build Info Card -->
            <v-card class="pa-4 mb-5">
                <div class="d-flex align-center justify-space-between flex-wrap ga-3">
                    <div>
                        <div class="text-caption text-medium-emphasis">当前节点标识</div>
                        <div class="text-subtitle-1 font-weight-bold mono-id">{{ state.self }}</div>
                    </div>
                    <div class="d-flex align-center flex-wrap ga-3 text-body-2 tabular-nums">
                        <span v-if="state.head" class="text-medium-emphasis">
                            协议 v{{ state.protocol }} · 格式 v{{ state.format }} · 高度 {{ state.head.seq.toLocaleString("zh-CN") }}
                        </span>
                        <template v-if="state.networkEnabled && state.update">
                            <v-chip
                                size="small"
                                :color="
                                    state.update.failed
                                        ? 'error'
                                        : state.update.latest && state.update.current !== state.update.latest
                                          ? 'warning'
                                          : 'success'
                                "
                            >
                                构建 {{ state.update.current?.slice(0, 10) || "未知" }}
                                <template v-if="state.update.latest && state.update.current !== state.update.latest">
                                    → 最新 {{ state.update.latest.slice(0, 10) }}
                                </template>
                            </v-chip>
                            <v-btn
                                size="x-small"
                                variant="tonal"
                                :loading="state.update.checking"
                                :disabled="busy"
                                @click="request('/update', {})"
                            >
                                检查构建更新
                            </v-btn>
                        </template>
                    </div>
                </div>
                <div v-if="state.head?.id" class="mt-2 text-caption text-medium-emphasis mono-id">链头 ID：{{ state.head.id }}</div>
            </v-card>

            <!-- Filter Metric Cards -->
            <v-row v-if="state.metrics" dense class="mb-5">
                <v-col v-for="(label, key) in metrics" :key="key" cols="6" sm="3" md="auto" class="flex-grow-1">
                    <v-card
                        class="pa-3 h-100"
                        :color="filter === key ? 'primary' : undefined"
                        :variant="filter === key ? 'tonal' : 'flat'"
                        :disabled="busy"
                        :aria-pressed="filter === key"
                        @click="selectStatus(key)"
                    >
                        <div class="text-caption text-medium-emphasis">{{ label }}</div>
                        <div
                            class="text-h6 font-weight-bold tabular-nums"
                            :class="{ 'text-error': key === 'error' && state.metrics.error }"
                        >
                            {{ state.metrics[key].toLocaleString("zh-CN") }}
                        </div>
                    </v-card>
                </v-col>
            </v-row>

            <!-- Peer Nodes Table Card -->
            <v-card class="mb-6">
                <v-card-item>
                    <v-card-title class="text-subtitle-1 font-weight-bold">联邦节点列表</v-card-title>
                    <template #append>
                        <div class="d-flex align-center flex-wrap ga-2">
                            <v-form class="d-flex align-center ga-2" @submit.prevent="request('', undefined, { peers: 1 })">
                                <v-text-field
                                    v-model="search"
                                    label="搜索节点地址或公钥"
                                    density="compact"
                                    :prepend-inner-icon="mdiMagnify"
                                    clearable
                                    style="min-width: 220px"
                                    @click:clear="
                                        search = '';
                                        request('', undefined, { peers: 1 });
                                    "
                                />
                                <v-btn type="submit" size="small" variant="tonal" :disabled="busy">搜索</v-btn>
                            </v-form>
                            <v-btn color="primary" size="small" :prepend-icon="mdiPlus" @click="openAddPeer">配置节点策略</v-btn>
                        </div>
                    </template>
                </v-card-item>
                <v-divider />

                <div v-if="state.peers.length" class="table-scroll">
                    <v-table hover density="comfortable">
                        <thead>
                            <tr>
                                <th>节点地址</th>
                                <th>信任策略</th>
                                <th class="text-end">已拉取 / 对端事件</th>
                                <th>最近拉取时间</th>
                                <th>运行状态</th>
                                <th class="text-end">操作</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="p in state.peers" :key="p.url">
                                <td class="cell-nowrap">
                                    <ServerLink v-if="!p.blocked" :origin="p.url" />
                                    <span v-else class="mono-id text-medium-emphasis">{{ p.url }}</span>
                                </td>
                                <td class="cell-nowrap">
                                    <v-chip v-if="p.blocked" size="x-small" color="error">
                                        {{ p.mode !== "blocked" ? "继承封禁" : policies[p.mode] }}
                                    </v-chip>
                                    <span v-else :class="p.mode === 'trusted' ? 'font-weight-medium' : 'text-medium-emphasis'">
                                        {{ policies[p.mode] }}
                                    </span>
                                </td>
                                <td class="text-end cell-nowrap" :title="p.remoteHeadId || ''">
                                    {{ p.height.toLocaleString("zh-CN") }} / {{ p.remoteHeight?.toLocaleString("zh-CN") ?? "未知" }}
                                </td>
                                <td class="cell-nowrap text-medium-emphasis">
                                    {{ p.lastPull ? new Date(p.lastPull).toLocaleString("zh-CN") : "尚无记录" }}
                                </td>
                                <td>
                                    <v-chip size="x-small" :color="peerStatusMeta(p).color">{{ peerStatusMeta(p).text }}</v-chip>
                                    <div v-if="p.bannedAt" class="text-caption text-medium-emphasis mt-1">
                                        {{ new Date(p.bannedAt).toLocaleString("zh-CN") }}
                                    </div>
                                    <div v-if="p.relay && !p.blocked" class="text-caption text-medium-emphasis mt-1">
                                        经由 {{ p.relay }}
                                    </div>
                                    <div v-if="p.announceError && !p.blocked" class="text-caption text-warning mt-1">节点通告失败</div>
                                </td>
                                <td class="text-end cell-nowrap">
                                    <div class="d-inline-flex align-center ga-1">
                                        <v-btn
                                            size="x-small"
                                            variant="tonal"
                                            :disabled="busy || !state.networkEnabled || p.blocked || p.pulling"
                                            @click="request('/sync', { url: p.url })"
                                        >
                                            拉取
                                        </v-btn>
                                        <v-btn size="x-small" variant="text" :disabled="busy" @click="editPeer(p)">策略</v-btn>
                                        <v-btn
                                            v-if="!p.blocked || p.mode === 'blocked'"
                                            size="x-small"
                                            variant="tonal"
                                            :color="p.blocked ? 'primary' : 'error'"
                                            :disabled="busy"
                                            @click="changeBan(p)"
                                        >
                                            {{ p.blocked ? "解封" : "封禁" }}
                                        </v-btn>
                                    </div>
                                </td>
                            </tr>
                        </tbody>
                    </v-table>
                </div>
                <div v-else class="pa-6 text-center text-medium-emphasis text-body-2">当前筛选条件下无节点记录。</div>

                <template v-if="state.pagination.peers.pages > 1">
                    <v-divider />
                    <div class="pa-3 d-flex justify-center">
                        <v-pagination
                            :disabled="busy"
                            :model-value="state.pagination.peers.page"
                            :length="state.pagination.peers.pages"
                            @update:model-value="(n) => request('', undefined, { peers: n })"
                        />
                    </div>
                </template>
            </v-card>

            <!-- User Permissions & Effective Blocklist Cards -->
            <v-row dense>
                <v-col cols="12" md="7">
                    <v-card class="h-100">
                        <v-card-item>
                            <v-card-title class="text-subtitle-1 font-weight-bold">本节点用户权限限制</v-card-title>
                            <v-card-subtitle>限制指定 64 位公开用户 ID 在本节点执行特定变更操作</v-card-subtitle>
                        </v-card-item>
                        <v-divider />
                        <div class="pa-4">
                            <v-form @submit.prevent="request('/permissions', { user: actor.trim(), action, allow: false })">
                                <v-row dense>
                                    <v-col cols="12" sm="7">
                                        <v-text-field v-model="actor" label="64 位公开用户 ID" density="compact" />
                                    </v-col>
                                    <v-col cols="12" sm="5">
                                        <v-select v-model="action" :items="choices(actions)" label="受限操作" density="compact" />
                                    </v-col>
                                </v-row>
                                <v-btn
                                    type="submit"
                                    color="primary"
                                    size="small"
                                    class="mt-3"
                                    :disabled="busy || !/^[0-9a-f]{64}$/.test(actor.trim())"
                                >
                                    添加操作限制
                                </v-btn>
                            </v-form>
                        </div>
                        <v-divider />
                        <v-list v-if="state.rules.length" density="compact">
                            <v-list-item v-for="r in state.rules" :key="r.user + r.action" :subtitle="actions[r.action]">
                                <template #title>
                                    <span class="mono-id">{{ r.user }}</span>
                                </template>
                                <template #append>
                                    <v-btn
                                        size="x-small"
                                        variant="tonal"
                                        :disabled="busy"
                                        @click="request('/permissions', { ...r, allow: true })"
                                    >
                                        解除限制
                                    </v-btn>
                                </template>
                            </v-list-item>
                        </v-list>
                        <div v-else class="pa-5 text-body-2 text-medium-emphasis">当前未配置任何用户权限限制。</div>
                        <template v-if="state.pagination.rules.pages > 1">
                            <v-divider />
                            <div class="pa-2 d-flex justify-center">
                                <v-pagination
                                    :disabled="busy"
                                    :model-value="state.pagination.rules.page"
                                    :length="state.pagination.rules.pages"
                                    @update:model-value="(n) => request('', undefined, { rules: n })"
                                />
                            </div>
                        </template>
                    </v-card>
                </v-col>

                <v-col cols="12" md="5">
                    <v-card class="h-100">
                        <v-card-item>
                            <v-card-title class="text-subtitle-1 font-weight-bold">
                                生效封禁节点名单（{{ state.pagination.blocked.total }}）
                            </v-card-title>
                            <v-card-subtitle>包含本站直接封禁及从完全信任节点继承的封禁列表</v-card-subtitle>
                        </v-card-item>
                        <v-divider />
                        <v-list v-if="state.blocked.length" density="compact">
                            <v-list-item v-for="url in state.blocked" :key="url">
                                <span class="mono-id">{{ url }}</span>
                            </v-list-item>
                        </v-list>
                        <div v-else class="pa-5 text-body-2 text-medium-emphasis">当前无生效的封禁节点。</div>
                        <template v-if="state.pagination.blocked.pages > 1">
                            <v-divider />
                            <div class="pa-2 d-flex justify-center">
                                <v-pagination
                                    :disabled="busy"
                                    :model-value="state.pagination.blocked.page"
                                    :length="state.pagination.blocked.pages"
                                    @update:model-value="(n) => request('', undefined, { blocked: n })"
                                />
                            </div>
                        </template>
                    </v-card>
                </v-col>
            </v-row>

            <!-- Add / Edit Peer Strategy Dialog -->
            <v-dialog v-model="peerDialog" max-width="480">
                <v-card>
                    <v-card-title class="pt-4 px-5 font-weight-bold">配置节点信任策略</v-card-title>
                    <v-form @submit.prevent="savePeer">
                        <v-card-text class="px-5 py-3">
                            <p class="text-caption text-medium-emphasis mb-3">
                                「完全信任」策略将采信该节点签发的旧账户派生绑定，并自动继承其直接封禁的节点名单。
                            </p>
                            <v-text-field
                                id="admin-peer"
                                v-model="peer"
                                label="远端节点 HTTPS 根地址"
                                placeholder="https://node.example.org"
                                class="mb-3"
                            />
                            <v-select v-model="mode" :items="choices(policies)" label="本节点策略" />
                            <v-alert v-if="error" type="error" density="compact" class="mt-3">{{ error }}</v-alert>
                        </v-card-text>
                        <v-divider />
                        <v-card-actions class="px-5 py-3">
                            <v-spacer />
                            <v-btn variant="text" @click="peerDialog = false">取消</v-btn>
                            <v-btn type="submit" color="primary" variant="flat" :loading="busy" :disabled="!peer.trim()"> 保存策略 </v-btn>
                        </v-card-actions>
                    </v-form>
                </v-card>
            </v-dialog>
        </template>
    </section>
</template>
