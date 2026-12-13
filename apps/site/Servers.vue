<script setup>
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { mdiArrowLeft, mdiMagnify } from "@mdi/js";
import { apiUrl } from "./api";
import ServerLink from "./ServerLink.vue";

const selected = new URLSearchParams(location.search).get("origin");
const search = ref(""),
    query = ref(""),
    page = ref(1),
    size = ref(25);
const nodes = ref([]),
    total = ref(0),
    loading = ref(true),
    error = ref(false);
const node = computed(() => nodes.value[0]);
const headers = [
    { title: "节点地址", key: "url" },
    { title: "同步状态", key: "status" },
    { title: "本地事件", key: "height", align: "end" },
    { title: "对端事件", key: "remoteHeight", align: "end" },
];
function status(n) {
    if (n.error) return "同步异常";
    if (n.local) return "本地日志";
    if (n.pulling) return "正在同步";
    if (n.remoteHeight == null) return "等待握手";
    return n.height < Number(n.remoteHeight) ? "追赶中" : "已追平";
}
const count = (n) => (n == null ? "—" : Number(n).toLocaleString("zh-CN"));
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
        <v-btn v-if="selected" href="/servers/" variant="text" :prepend-icon="mdiArrowLeft">联邦服务器</v-btn>
        <h1>{{ selected ? "服务器详情" : "联邦服务器" }}</h1>
        <v-alert v-if="error" type="warning" class="my-4">服务器状态读取失败 <v-btn variant="text" @click="refresh()">重试</v-btn></v-alert>
        <template v-if="selected">
            <v-progress-linear v-if="loading" indeterminate />
            <v-list v-else-if="node" lines="two" class="mt-5">
                <v-list-item :title="node.url" :subtitle="node.local ? '本站' : '联邦节点'" />
                <v-divider />
                <v-list-item title="同步状态" :subtitle="status(node)" />
                <v-list-item title="本地事件" :subtitle="count(node.height)" />
                <v-list-item v-if="!node.local" title="对端事件" :subtitle="count(node.remoteHeight)" />
                <v-list-item
                    v-if="!node.local"
                    title="最近拉取"
                    :subtitle="node.lastPull ? new Date(node.lastPull).toLocaleString() : '尚无记录'"
                />
                <v-list-item title="节点公钥"
                    ><div class="text-break">{{ node.key || "尚未取得" }}</div></v-list-item
                >
            </v-list>
            <v-empty-state v-else-if="!error" title="找不到该服务器" />
        </template>
        <template v-else>
            <v-text-field
                v-model="search"
                class="mt-6 mb-4"
                max-width="32rem"
                label="搜索节点地址或公钥"
                :prepend-inner-icon="mdiMagnify"
                clearable
            />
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
                no-data-text="没有匹配的节点"
            >
                <template #item.url="{ item }"><ServerLink :origin="item.url" /></template>
                <template #item.status="{ item }">{{ status(item) }}</template>
                <template #item.height="{ item }">{{ count(item.height) }}</template>
                <template #item.remoteHeight="{ item }">{{ count(item.remoteHeight) }}</template>
            </v-data-table-server>
        </template>
    </section>
</template>
