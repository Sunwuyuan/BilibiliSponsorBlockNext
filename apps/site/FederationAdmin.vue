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
const actions = { submit: "提交片段和搬运关联", vote: "投票", name: "修改用户名" };
const choices = (labels) => Object.entries(labels).map(([value, title]) => ({ value, title }));

function logout() {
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
        if (body) emit("notice", path === "/sync" ? "已开始拉取联邦事件" : "已保存本站策略");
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
            <h2 class="text-h6 mt-6">节点策略</h2>
            <p class="mb-3">完全信任会采信该节点的旧账户绑定，并继承它直接拉黑的节点。</p>
            <v-form @submit.prevent="savePeer"
                ><v-text-field id="admin-peer" v-model="peer" label="节点 HTTPS 地址" /><v-select
                    v-model="mode"
                    :items="choices(policies)"
                    label="本站策略"
                /><v-btn type="submit" :disabled="busy || !peer.trim()">保存节点策略</v-btn></v-form
            >
            <v-table v-if="state.peers.length"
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
                        <td>{{ policies[p.mode] }}</td>
                        <td>{{ p.height.toLocaleString() }} / {{ p.remoteHeight?.toLocaleString() ?? "未知" }}</td>
                        <td>{{ p.lastPull ? new Date(p.lastPull).toLocaleString() : "尚无记录" }}</td>
                        <td>
                            {{
                                p.blocked
                                    ? "已屏蔽"
                                    : p.pulling
                                      ? "正在拉取"
                                      : p.error
                                        ? "拉取失败，等待重试"
                                        : p.remoteHeight == null
                                          ? "等待握手"
                                          : p.height < p.remoteHeight
                                            ? "追赶中"
                                            : "已追平"
                            }}<span v-if="p.announceError"> · 节点通告失败</span>
                        </td>
                        <td>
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
            <p v-else class="my-3">尚未添加其他节点。</p>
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
