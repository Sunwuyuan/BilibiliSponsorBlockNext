<script setup>
import ServerLink from "./ServerLink.vue";
import { apiUrl } from "./api";
import { onMounted, onBeforeUnmount, ref } from "vue";

const emit = defineEmits(["notice"]);
const token = ref(""),
    state = ref(null),
    busy = ref(false),
    error = ref("");
const peer = ref(""),
    mode = ref("normal"),
    actor = ref(""),
    action = ref("submit");
const policies = { normal: "普通节点", trusted: "完全信任", blocked: "拉黑" };
const search = ref(""),
    filter = ref("all"),
    editing = ref(false);
const metrics = {
    all: "全部节点",
    synced: "已追平",
    behind: "追赶中",
    pending: "待握手",
    relay: "副本同步",
    error: "异常",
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
    "unsupported version": "协议或事件格式不兼容，请检查更新",
};
const actions = { submit: "提交片段和搬运关联", vote: "投票", name: "修改用户名" };
const choices = (labels) => Object.entries(labels).map(([value, title]) => ({ value, title }));

function logout() {
    filter.value = "all";
    search.value = "";
    editing.value = false;
    refreshController?.abort();
    state.value = null;
    token.value = peer.value = actor.value = error.value = "";
    mode.value = "normal";
    action.value = "submit";
}
let timer, refreshController;
onMounted(() => {
    timer = setInterval(() => {
        if (state.value && !document.hidden) request("", undefined, {}, true);
    }, 5000);
});
onBeforeUnmount(() => {
    clearInterval(timer);
    refreshController?.abort();
});
async function request(path = "", body, updatedPage = {}, background = false) {
    if (busy.value || (background && refreshController)) return;
    refreshController?.abort();
    const controller = new AbortController();
    refreshController = controller;
    if (!background) busy.value = true;
    error.value = "";
    try {
        const params = new URLSearchParams();
        params.set("filter", filter.value);
        params.set("q", (search.value || "").trim());
        for (const name of ["peers", "rules", "blocked"])
            params.set(name + "Page", updatedPage[name] || state.value?.pagination[name].page || 1);
        const res = await fetch(apiUrl("/api/federation/admin" + path + "?" + params), {
            method: body ? "POST" : "GET",
            cache: "no-store",
            redirect: "error",
            signal: controller.signal,
            headers: { Authorization: "Bearer " + token.value.trim(), "Content-Type": "application/json" },
            body: body && JSON.stringify(body),
        });
        if (res.status === 403) {
            logout();
            throw Error("管理令牌无效，或本站尚未配置 BSB_FEDERATION_ADMIN_TOKEN。");
        }
        if (res.status === 404) throw Error("本站尚未启用联邦管理接口，请检查 BSB_FEDERATION_ORIGIN。");
        if (!res.ok) throw Error(`管理请求失败（HTTP ${res.status}）`);
        const next = await res.json();
        if (controller.signal.aborted) return;
        state.value = next;
        if (body && path !== "/update") emit("notice", path === "/sync" ? "已开始拉取联邦事件" : "已保存本站策略");
    } catch (e) {
        if (!controller.signal.aborted) error.value = e.message;
    } finally {
        if (refreshController === controller) refreshController = null;
        if (!background) busy.value = false;
    }
}
function savePeer() {
    try {
        const url = new URL(peer.value.trim());
        if (url.protocol !== "https:" || url.port || url.href !== url.origin + "/" || url.origin === state.value.self) throw Error();
        peer.value = url.origin;
        return request("/peers", { url: url.origin, mode: mode.value });
    } catch {
        error.value = "请输入其他节点的 HTTPS 根地址，例如 https://node.example.org。";
    }
}
function editPeer(p) {
    editing.value = true;
    peer.value = p.url;
    mode.value = p.mode;
    document.getElementById("admin-peer")?.focus();
}
</script>
<template>
    <section>
        <h1 class="text-h4 mb-5">联邦管理</h1>
        <v-alert v-if="error" type="error" role="alert" class="mb-4">{{ error }}</v-alert>
        <v-form v-if="!state" class="account-search" @submit.prevent="request()">
            <v-text-field
                v-model="token"
                label="本站管理令牌"
                type="password"
                autocomplete="off"
                hint="使用 API 服务环境变量 BSB_FEDERATION_ADMIN_TOKEN 的值。"
                persistent-hint
            />
            <v-btn type="submit" color="primary" :loading="busy" :disabled="!token.trim()">进入后台</v-btn>
        </v-form>
        <template v-else>
            <div class="d-flex align-center flex-wrap ga-3">
                <strong>{{ state.self }}</strong><v-btn variant="text" :disabled="busy" @click="request()">刷新状态</v-btn
                ><v-btn variant="text" :disabled="busy" @click="logout">退出管理</v-btn>
            </div>
            <v-alert v-if="state.scanError" type="warning">公开数据扫描失败，节点将自动重试。</v-alert>
            <div v-if="state.metrics" class="node-metrics">
                <button
                    v-for="(label, key) in metrics"
                    :key="key"
                    :disabled="busy"
                    :aria-pressed="filter === key"
                    @click="selectStatus(key)"
                >
                    <span>{{ label }}</span><strong :class="{ 'text-error': key === 'error' && state.metrics.error }">{{
                        state.metrics[key].toLocaleString()
                    }}</strong>
                </button>
            </div>
            <details class="my-3">
                <summary>
                    本站日志与服务端更新 <span v-if="state.head"> · 高度 {{ state.head.seq.toLocaleString() }}</span
                    ><span v-if="state.update?.latest && state.update.current !== state.update.latest"> · 构建版本不同</span>
                </summary>
                <template v-if="state.head">
                    <p>协议 v{{ state.protocol }} · 事件格式 v{{ state.format }} · 本站高度 {{ state.head.seq }}</p>
                    <p v-if="state.head.id" style="overflow-wrap: anywhere">
                        链头 ID <code>{{ state.head.id }}</code>
                    </p>
                </template>
                <div v-if="state.networkEnabled && state.update" class="d-flex flex-wrap align-center ga-3 mt-3">
                    <span>服务端 {{ state.update.current?.slice(0, 12) || "版本未知" }}</span>
                    <span v-if="state.update.failed">更新检查失败</span>
                    <template v-else-if="state.update.latest">
                        <span v-if="state.update.current === state.update.latest">与最近成功构建一致</span>
                        <a
                            v-else
                            href="https://github.com/Sunwuyuan/BilibiliSponsorBlockNext/actions/workflows/image.yml"
                            target="_blank"
                            rel="noopener"
                            >最近成功构建 {{ state.update.latest.slice(0, 12) }}</a
                        >
                    </template>
                    <small v-if="state.update.checkedAt">上次检查 {{ new Date(state.update.checkedAt).toLocaleString() }}</small>
                    <v-btn variant="text" :loading="state.update.checking" :disabled="busy" @click="request('/update', {})">检查更新</v-btn>
                </div>
            </details>
            <div class="d-flex align-center flex-wrap ga-3 my-4">
                <h2 class="text-h6">节点管理</h2>
                <v-form
                    v-if="state.metrics"
                    class="d-flex align-center flex-grow-1 ga-2"
                    @submit.prevent="request('', undefined, { peers: 1 })"
                >
                    <v-text-field
                        v-model="search"
                        label="搜索地址或公钥"
                        hide-details
                        density="compact"
                        clearable
                        @click:clear="
                            search = '';
                            request('', undefined, { peers: 1 });
                        "
                    />
                    <v-btn type="submit" :disabled="busy">搜索</v-btn>
                </v-form>
                <v-btn variant="tonal" @click="editing = !editing">{{ editing ? "收起策略" : "添加节点" }}</v-btn>
            </div>
            <div v-show="editing">
                <p class="mb-3">完全信任会采信该节点的旧账户绑定，并继承它直接拉黑的节点。</p>
                <v-form @submit.prevent="savePeer"
                    ><v-text-field id="admin-peer" v-model="peer" label="节点 HTTPS 地址" /><v-select
                        v-model="mode"
                        :items="choices(policies)"
                        label="本站策略"
                    /><v-btn type="submit" :disabled="busy || !peer.trim()">保存节点策略</v-btn></v-form
                >
            </div>
            <v-table v-if="state.peers.length" density="compact" class="node-table"
                ><thead>
                    <tr>
                        <th>节点</th>
                        <th>策略</th>
                        <th>已拉取 / 对端事件数</th>
                        <th>最近拉取结束时间</th>
                        <th>状态</th>
                        <th>操作</th>
                    </tr>
                </thead>
                <tbody>
                    <tr v-for="p in state.peers" :key="p.url">
                        <td>
                            <ServerLink v-if="!p.blocked" :origin="p.url" /><template v-else>{{ p.url }}</template>
                        </td>
                        <td>{{ p.blocked && p.mode !== "blocked" ? "继承封禁" : policies[p.mode] }}</td>
                        <td :title="p.remoteHeadId || ''">
                            {{ p.height.toLocaleString() }} / {{ p.remoteHeight?.toLocaleString() ?? "未知" }}
                        </td>
                        <td>{{ p.lastPull ? new Date(p.lastPull).toLocaleString() : "尚无记录" }}</td>
                        <td>
                            {{
                                p.blocked
                                    ? p.banReason
                                        ? "自动封禁 · " + (syncErrors[p.banReason] || p.banReason)
                                        : "已封禁"
                                    : p.pulling
                                      ? "正在拉取"
                                      : p.error
                                        ? syncErrors[p.error] || "拉取失败，等待重试"
                                        : p.relay
                                          ? "副本同步"
                                          : p.remoteHeight == null
                                            ? "等待握手"
                                            : p.height < p.remoteHeight
                                              ? "追赶中"
                                              : state.head && p.remoteHeadId == null
                                                ? "高度一致（旧协议）"
                                                : "已追平"
                            }}<small v-if="p.bannedAt" class="d-block">{{ new Date(p.bannedAt).toLocaleString() }}</small
                            ><small v-if="p.relay && !p.blocked" class="d-block">经 {{ p.relay }}</small
                            ><span v-if="p.announceError && !p.blocked"> · 节点通告失败</span>
                        </td>
                        <td>
                            <v-btn
                                v-if="!p.blocked || p.mode === 'blocked'"
                                variant="tonal"
                                size="small"
                                :color="p.blocked ? 'primary' : 'error'"
                                :disabled="busy"
                                @click="changeBan(p)"
                                >{{ p.blocked ? "解封" : "封禁" }}</v-btn
                            >
                            <v-btn
                                variant="text"
                                :disabled="busy || !state.networkEnabled || p.blocked || p.pulling"
                                @click="request('/sync', { url: p.url })"
                                >立即拉取</v-btn
                            ><v-btn variant="text" :disabled="busy" @click="editPeer(p)">编辑</v-btn>
                        </td>
                    </tr>
                </tbody></v-table
            >
            <p v-else class="my-3">当前筛选下没有节点。</p>
            <v-pagination
                v-if="state.pagination.peers.pages > 1"
                :disabled="busy"
                :model-value="state.pagination.peers.page"
                :length="state.pagination.peers.pages"
                @update:model-value="(n) => request('', undefined, { peers: n })"
            />
            <v-expansion-panels flat class="mt-4"
                ><v-expansion-panel :title="`生效的屏蔽名单（${state.pagination.blocked.total}）`"
                    ><v-expansion-panel-text>
                        <ul v-if="state.blocked.length" class="ms-6">
                            <li v-for="url in state.blocked" :key="url">{{ url }}</li>
                        </ul>
                        <p v-else>当前没有屏蔽节点。</p>
                        <v-pagination
                            v-if="state.pagination.blocked.pages > 1"
                            :disabled="busy"
                            :model-value="state.pagination.blocked.page"
                            :length="state.pagination.blocked.pages"
                            @update:model-value="(n) => request('', undefined, { blocked: n })"
                        /> </v-expansion-panel-text></v-expansion-panel
            ></v-expansion-panels>
            <h2 class="text-h6 mt-6">本站用户权限</h2>
            <v-form @submit.prevent="request('/permissions', { user: actor.trim(), action, allow: false })"
                ><v-text-field v-model="actor" label="公开用户 ID" hint="输入账户对应的 64 位公开用户 ID。" /><v-select
                    v-model="action"
                    :items="choices(actions)"
                    label="限制的操作"
                /><v-btn type="submit" :disabled="busy || !/^[0-9a-f]{64}$/.test(actor.trim())">添加限制</v-btn></v-form
            >
            <v-list v-if="state.rules.length"
                ><v-list-item v-for="r in state.rules" :key="r.user + r.action" :subtitle="actions[r.action]"
                    ><template #title
                        ><span class="text-break">{{ r.user }}</span></template
                    ><template #append
                        ><v-btn variant="text" :disabled="busy" @click="request('/permissions', { ...r, allow: true })"
                            >解除限制</v-btn
                        ></template
                    ></v-list-item
                ></v-list
            >
            <p v-else class="my-3">当前没有用户权限限制。</p>
            <v-pagination
                v-if="state.pagination.rules.pages > 1"
                :disabled="busy"
                :model-value="state.pagination.rules.page"
                :length="state.pagination.rules.pages"
                @update:model-value="(n) => request('', undefined, { rules: n })"
            />
        </template>
    </section>
</template>
<style scoped>
.node-metrics {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(108px, 1fr));
    gap: 10px;
    margin: 16px 0;
}
.node-metrics button {
    text-align: left;
    border: 1px solid rgba(var(--v-theme-on-surface), 0.16);
    border-radius: 12px;
    padding: 12px 16px;
    font-size: 0.85rem;
}
.node-metrics button:hover,
.node-metrics button[aria-pressed="true"] {
    border-color: rgb(var(--v-theme-primary));
    background: rgba(var(--v-theme-primary), 0.07);
}
.node-metrics strong {
    display: block;
    font-size: 1.5rem;
    font-variant-numeric: tabular-nums;
}
.node-table td:last-child {
    white-space: nowrap;
    position: sticky;
    right: 0;
    background: rgb(var(--v-theme-surface));
}
@media (max-width: 700px) {
    .node-table td:last-child {
        position: static;
    }
}
</style>
