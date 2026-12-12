<script setup>
import { onMounted, onBeforeUnmount, ref } from "vue";
import { apiUrl } from "./api";
import ServerLink from "./ServerLink.vue";
const selected = new URLSearchParams(location.search).get("origin");
const nodes = ref([]),
    loaded = ref(false),
    error = ref(false);
const controller = new AbortController();
let timer;
async function refresh() {
    try {
        const r = await fetch(apiUrl("/api/federation/servers"), { signal: controller.signal });
        if (!r.ok) throw Error();
        nodes.value = await r.json();
        error.value = false;
        loaded.value = true;
    } catch {
        error.value = true;
    }
}
onMounted(() => {
    refresh();
    timer = setInterval(refresh, 10000);
});
onBeforeUnmount(() => {
    clearInterval(timer);
    controller.abort();
});
</script>
<template>
    <section>
        <h1>{{ selected ? "服务器详情" : "联邦服务器" }}</h1>
        <v-alert v-if="error" type="warning">服务器状态读取失败</v-alert>
        <p v-if="loaded && selected && !nodes.some((n) => n.url === selected)">本站没有该服务器的公开记录。</p>
        <article v-for="n in nodes.filter((n) => !selected || n.url === selected)" :key="n.url" class="my-5">
            <h2><ServerLink :origin="n.url" /></h2>
            <p>
                {{ n.local ? "本站" : "联邦节点" }} ·
                {{
                    n.error
                        ? "同步异常"
                        : n.local
                          ? "本地日志"
                          : n.pulling
                            ? "正在同步"
                            : n.remoteHeight == null
                              ? "等待握手"
                              : n.height < Number(n.remoteHeight)
                                ? "追赶中"
                                : "已追平"
                }}
            </p>
            <p>
                本地事件数 {{ n.height.toLocaleString() }}
                <template v-if="!n.local"> / 对端 {{ n.remoteHeight == null ? "未知" : Number(n.remoteHeight).toLocaleString() }}</template>
            </p>
            <p v-if="!n.local">最近拉取结束时间 {{ n.lastPull ? new Date(n.lastPull).toLocaleString() : "尚无记录" }}</p>
            <p style="overflow-wrap: anywhere">节点公钥 {{ n.key || "尚未取得" }}</p>
        </article>
    </section>
</template>
