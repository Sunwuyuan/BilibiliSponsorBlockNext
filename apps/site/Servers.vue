<script setup>
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { mdiContentCopy, mdiMagnify, mdiRefresh } from "@mdi/js";
import { apiUrl } from "./api";

const selected = new URLSearchParams(location.search).get("origin");
const search = ref(""),
    query = ref(""),
    page = ref(1),
    size = ref(25);
const nodes = ref([]),
    total = ref(0),
    loading = ref(true),
    error = ref(false),
    copied = ref(false);
const node = computed(() => nodes.value[0]);
const headers = [
    { title: "节点地址", key: "url" },
    { title: "角色", key: "role", width: 110 },
    { title: "同步状态", key: "status", width: 130 },
    { title: "本地事件高度", key: "height", align: "end" },
    { title: "对端事件高度", key: "remoteHeight", align: "end" },
];
const serverHref = (origin) => "/servers/?" + new URLSearchParams({ origin });

function statusMeta(n) {
    if (n.error) return { text: "同步异常", color: "error" };
    if (n.local) return { text: "本地节点", color: "primary" };
    if (n.pulling) return { text: "正在同步", color: "info" };
    if (n.remoteHeight == null) return { text: "等待握手", color: "secondary" };
    return n.height < Number(n.remoteHeight) ? { text: "追赶中", color: "warning" } : { text: "已同步", color: "success" };
}
const count = (n) => (n == null ? "—" : Number(n).toLocaleString("zh-CN"));

async function copyKey(val) {
    if (!val) return;
    try {
        await navigator.clipboard.writeText(val);
        copied.value = true;
        setTimeout(() => (copied.value = false), 1800);
    } catch {
        // Ignore clipboard unavailability
    }
}

let controller, timer, debounce;
watch(search, (value) => {
    clearTimeout(debounce);
    debounce = setTimeout(() => {
        query.value = value || "";
        page.value = 1;
    }, 200);
});
async function refresh(background = false) {
    clearTimeout(timer);
    controller?.abort();
    const request = (controller = new AbortController());
    if (!background) loading.value = true;
    error.value = false;
    try {
        const params = new URLSearchParams({ page: page.value, size: size.value, q: query.value });
        if (selected) params.set("origin", selected);
        const response = await fetch(apiUrl("/api/federation/servers?" + params), { signal: request.signal });
        if (!response.ok) throw Error();
        const data = await response.json();
        nodes.value = data.items;
        total.value = data.total;
        page.value = data.page;
    } catch {
        if (!request.signal.aborted) error.value = true;
    } finally {
        if (!request.signal.aborted) {
            loading.value = false;
            timer = setTimeout(() => refresh(true), 10000);
        }
    }
}
watch([page, size, query], () => refresh(), { immediate: true });
onBeforeUnmount(() => {
    controller?.abort();
    clearTimeout(timer);
    clearTimeout(debounce);
});
</script>
<template>
    <section>
        <div class="page-header">
            <div>
                <h1>{{ selected ? "节点详情" : "联邦服务器" }}</h1>
                <p v-if="!selected" class="page-subtitle">已发现的联邦节点与事件日志复制进度，每 10 秒自动更新。</p>
            </div>
            <v-btn variant="outlined" size="small" :prepend-icon="mdiRefresh" :loading="loading" @click="refresh()">刷新</v-btn>
        </div>

        <v-alert v-if="error" type="warning" class="mb-4">
            <div class="d-flex align-center justify-space-between flex-wrap ga-2">
                <span>读取联邦服务器状态失败。</span>
                <v-btn size="small" variant="tonal" @click="refresh()">重试</v-btn>
            </div>
        </v-alert>

        <template v-if="selected">
            <v-card v-if="loading && !node" class="pa-6">
                <v-progress-linear indeterminate color="primary" />
            </v-card>
            <v-card v-else-if="node" class="pa-5">
                <div class="d-flex align-center justify-space-between flex-wrap ga-3 mb-4">
                    <div class="text-h6 font-weight-bold mono-id">{{ node.url }}</div>
                    <div class="d-flex align-center ga-2">
                        <span class="text-caption text-medium-emphasis">{{ node.local ? "当前站点" : "联邦节点" }}</span>
                        <v-chip :color="statusMeta(node).color" size="x-small">{{ statusMeta(node).text }}</v-chip>
                    </div>
                </div>

                <v-divider class="mb-4" />

                <dl class="kv-grid mb-4">
                    <div class="kv-item">
                        <dt>本地已同步事件数</dt>
                        <dd class="tabular-nums">{{ count(node.height) }}</dd>
                    </div>
                    <div v-if="!node.local" class="kv-item">
                        <dt>对端通告事件数</dt>
                        <dd class="tabular-nums">{{ count(node.remoteHeight) }}</dd>
                    </div>
                    <div v-if="!node.local" class="kv-item">
                        <dt>最近拉取时间</dt>
                        <dd>{{ node.lastPull ? new Date(node.lastPull).toLocaleString("zh-CN") : "尚无记录" }}</dd>
                    </div>
                </dl>

                <v-divider class="mb-4" />

                <div>
                    <div class="d-flex align-center justify-space-between mb-1">
                        <span class="text-caption text-medium-emphasis">节点 Ed25519 公钥</span>
                        <v-btn v-if="node.key" size="x-small" variant="text" :prepend-icon="mdiContentCopy" @click="copyKey(node.key)">
                            {{ copied ? "已复制" : "复制公钥" }}
                        </v-btn>
                    </div>
                    <div class="mono-id">{{ node.key || "尚未完成节点握手验签" }}</div>
                </div>
            </v-card>
            <v-card v-else-if="!error" class="py-6">
                <v-empty-state title="未找到指定节点" text="该地址不在当前节点的联邦目录中。" />
            </v-card>
        </template>

        <template v-else>
            <v-card>
                <div class="pa-4">
                    <v-text-field
                        v-model="search"
                        max-width="26rem"
                        density="compact"
                        label="按节点地址或公钥筛选"
                        :prepend-inner-icon="mdiMagnify"
                        clearable
                    />
                </div>
                <v-divider />
                <v-data-table-server
                    v-model:page="page"
                    v-model:items-per-page="size"
                    :items-per-page-options="[10, 25, 50]"
                    :headers="headers"
                    :items="nodes"
                    :items-length="total"
                    :loading="loading"
                    item-value="url"
                    disable-sort
                    hover
                    no-data-text="没有符合筛选条件的联邦节点"
                >
                    <template #item.url="{ item }">
                        <a :href="serverHref(item.url)" class="font-weight-medium mono-id">{{ item.url }}</a>
                    </template>
                    <template #item.role="{ item }">
                        <span class="text-medium-emphasis">{{ item.local ? "当前站点" : "联邦节点" }}</span>
                    </template>
                    <template #item.status="{ item }">
                        <v-chip :color="statusMeta(item).color" size="x-small">{{ statusMeta(item).text }}</v-chip>
                    </template>
                    <template #item.height="{ item }">{{ count(item.height) }}</template>
                    <template #item.remoteHeight="{ item }">{{ count(item.remoteHeight) }}</template>
                </v-data-table-server>
            </v-card>
        </template>
    </section>
</template>
