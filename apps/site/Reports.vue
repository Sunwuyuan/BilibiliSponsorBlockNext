<script setup>
import { computed, onMounted, onBeforeUnmount, ref } from "vue";
import Browser from "./Browser.vue";
import Portal from "./Portal.vue";
import ServerLink from "./ServerLink.vue";
import { apiUrl } from "./api";
const props = defineProps({ p: Object, reportPath: String });
const emit = defineEmits(["navigate", "notice"]);
const local = ref(null),
    peers = ref([]),
    directoryError = ref(false);
const controller = new AbortController();
// Each reporting endpoint paginates its own records. A smaller source must not
// repeat its last page when another source still has results.
const combined = computed(() => {
    const sources = [{ url: local.value, report: props.p }, ...peers.value.filter((n) => n.report)];
    const params = new URLSearchParams(location.search);
    const requested = Number(params.get("page") || 1);
    const pages = Math.max(1, ...sources.map((n) => n.report.pages || 1));
    const number = !Number.isInteger(requested) ? 1 : requested < 1 || requested > pages ? pages : requested;
    const visible = sources.filter((n) => (n.report.number || 1) === number);
    const records = props.p.records && visible.flatMap((n) => (n.report.records || []).map((row) => ({ ...row, origin: n.url })));
    if (records && sources.length > 1) {
        const sort = params.get("sort") || "-timesubmitted",
            key = sort.replace(/^-/, "");
        if (props.p.columns.includes(key)) {
            const collator = new Intl.Collator("zh-CN", { numeric: true });
            records.sort((a, b) => (sort.startsWith("-") ? -1 : 1) * collator.compare(a[key] ?? "", b[key] ?? ""));
        }
    }
    return {
        ...props.p,
        pages,
        number,
        records,
        leaders: visible
            .flatMap((n) => (n.report.leaders || []).map((row, i) => [...row, n.url, (n.report.start || 1) + i]))
            .sort((a, b) => b[1] - a[1]),
        days: visible
            .flatMap((n) => (n.report.days || []).map((day) => ({ ...day, origin: n.url })))
            .sort((a, b) => String(b.date).localeCompare(String(a.date))),
    };
});
async function load(peer) {
    peer.loading = true;
    peer.error = false;
    try {
        const path = props.reportPath || location.pathname + location.search;
        const response = await fetch(apiUrl("/api/federation/report?" + new URLSearchParams({ server: peer.url, path })), {
            signal: controller.signal,
        });
        if (response.status === 404) {
            peer.missing = true;
            return;
        }
        if (!response.ok) throw Error();
        const result = await response.json();
        if (!["index", "video", "uuid", "userid", "home", "overview", "ranking"].includes(result.kind)) throw Error();
        peer.report = result;
    } catch {
        peer.error = true;
    } finally {
        peer.loading = false;
    }
}
onMounted(async () => {
    try {
        const response = await fetch(apiUrl("/api/federation/servers"), { signal: controller.signal });
        if (response.status === 404) return;
        if (!response.ok) throw Error();
        const nodes = await response.json();
        local.value = nodes.find((n) => n.local)?.url;
        peers.value = nodes.filter((n) => !n.local);
        await Promise.all(peers.value.filter((n) => n.key).map(load));
    } catch {
        directoryError.value = true;
    }
});
onBeforeUnmount(() => controller.abort());
</script>
<template>
    <div>
        <p v-if="local" class="my-3">来源服务器 <ServerLink :origin="local" /></p>
        <Browser v-if="p.records" :p="combined" :origin="local" @navigate="emit('navigate', $event)" @notice="emit('notice', $event)" />
        <Portal v-else-if="p.kind !== 'missing' || !peers.length" :p="combined" :origin="local" @navigate="emit('navigate', $event)" />
        <v-alert v-if="directoryError" type="warning">联邦服务器目录读取失败</v-alert>
        <section v-for="peer in peers" :key="peer.url" class="mt-6">
            <p>来源服务器 <ServerLink :origin="peer.url" /></p>
            <p v-if="!peer.key">等待节点验签</p>
            <p v-else-if="peer.loading">正在读取服务器数据…</p>
            <p v-else-if="peer.error">无法读取服务器数据 <v-btn variant="text" @click="load(peer)">重试</v-btn></p>
            <p v-else-if="peer.missing">该服务器没有此记录。</p>
            <Browser
                v-else-if="peer.report?.records"
                :p="peer.report"
                :origin="peer.url"
                secondary
                :hide-records="!!p.records"
                @navigate="emit('navigate', $event)"
                @notice="emit('notice', $event)"
            />
            <Portal v-else-if="peer.report" :p="peer.report" :origin="peer.url" secondary @navigate="emit('navigate', $event)" />
        </section>
    </div>
</template>
