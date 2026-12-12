<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { apiUrl } from "./api";
import ServerLink from "./ServerLink.vue";

const props = defineProps({ page: Object });
const emit = defineEmits(["navigate"]);
const sources = ref([{ local: true, report: props.page }]);
const loading = ref(false),
    directoryError = ref(false);
const controller = new AbortController();
const pageSize = 30,
    dayMs = 86400000;
const pageParam = Number(new URLSearchParams(location.search).get("page") || 1);
const requested = Number.isSafeInteger(pageParam) && pageParam > 0 ? pageParam : 1;
const pages = computed(() => Math.max(1, ...sources.value.map((s) => s.report?.pages || 1)));
const number = computed(() => {
    return Math.min(requested, pages.value);
});
// Every node reports one row per Beijing calendar day, newest first. Recover
// its snapshot date even when the API clamped the requested page to its last.
function newestDay(report) {
    return Date.parse(report.days[0].date) / dayMs + (report.number - 1) * pageSize;
}
const endDay = computed(
    () => Math.max(...sources.value.filter((s) => s.report?.days.length).map((s) => newestDay(s.report))) - (number.value - 1) * pageSize,
);
const days = computed(() => {
    const totals = new Map();
    for (const source of sources.value) {
        for (const d of source.days || source.report?.days || []) {
            const day = Date.parse(d.date) / dayMs;
            if (day > endDay.value || day <= endDay.value - pageSize) continue;
            const row = totals.get(d.date) || { date: d.date, dau: 0, dailySubmissions: 0, dailyCoveredVideos: 0 };
            for (const key of ["dau", "dailySubmissions", "dailyCoveredVideos"]) row[key] += Number(d[key]);
            totals.set(d.date, row);
        }
    }
    return [...totals.values()].sort((a, b) => b.date.localeCompare(a.date));
});
function sum(key) {
    const values = sources.value.map((s) => s.report?.summary?.[key]).filter((v) => v != null);
    return values.length ? values.reduce((n, v) => n + Number(v), 0).toLocaleString("zh-CN") : "—";
}
async function read(source, n) {
    const path = "/stats/overview/?page=" + n;
    const endpoint = source.local ? "/api/site" + path : "/api/federation/report?" + new URLSearchParams({ server: source.url, path });
    const r = await fetch(apiUrl(endpoint), { signal: controller.signal });
    if (!r.ok) throw Error();
    const report = await r.json();
    if (report.kind !== "overview" || !Array.isArray(report.days)) throw Error();
    return report;
}
async function refresh() {
    loading.value = true;
    directoryError.value = false;
    try {
        const r = await fetch(apiUrl("/api/federation/servers"), { signal: controller.signal });
        if (r.status === 404) return;
        if (!r.ok) throw Error();
        const nodes = await r.json();
        await Promise.all(
            nodes.map(async (s) => {
                if (s.local) s.report = props.page;
                else if (s.key) {
                    try {
                        s.report = await read(s, requested);
                    } catch {
                        s.error = true;
                    }
                }
            }),
        );
        sources.value = nodes;
        // Node snapshots can span different dates. Read only the pages that
        // intersect the global date window (at most two pages per source).
        await Promise.all(
            sources.value.map(async (s) => {
                if (!s.report?.days.length) return;
                const offset = newestDay(s.report) - endDay.value;
                const first = Math.max(1, Math.floor(offset / pageSize) + 1);
                const last = Math.min(s.report.pages, Math.floor((offset + pageSize - 1) / pageSize) + 1);
                const requests = [];
                for (let page = first; page <= last; page++) requests.push(page === s.report.number ? s.report : read(s, page));
                try {
                    s.days = (await Promise.all(requests)).flatMap((r) => r.days);
                } catch {
                    s.error = true;
                }
            }),
        );
    } catch {
        directoryError.value = true;
    } finally {
        loading.value = false;
    }
}
onMounted(refresh);
onBeforeUnmount(() => controller.abort());
</script>
<template>
    <section>
        <h1>社区数据</h1>
        <p class="lede">各服务器合计覆盖 {{ sum("coveredVideos") }} 个视频，过去 30 天贡献人数合计 {{ sum("mau30") }} 人。</p>
        <p v-if="sources.some((s) => s.url && s.report)">
            参与汇总的服务器
            <template v-for="s in sources.filter((s) => s.url && s.report)" :key="s.url"
                ><ServerLink class="me-2" :origin="s.url"
            /></template>
        </p>
        <p v-if="loading" role="status">正在汇总服务器数据…</p>
        <v-alert v-if="directoryError || sources.some((s) => s.error || (!s.local && !s.key))" type="warning"
            >部分数据未取得。<template v-for="s in sources.filter((s) => s.error || (!s.local && !s.key))" :key="s.url"
                ><ServerLink :origin="s.url" /> {{ s.key ? "读取失败" : "等待验签" }} </template
            ><v-btn :disabled="loading" variant="text" @click="refresh">重试</v-btn></v-alert
        >
        <h2>每日标注</h2>
        <v-table
            ><thead>
                <tr>
                    <th>日期（北京时间）</th>
                    <th>贡献人数</th>
                    <th>提交片段</th>
                    <th>新增视频</th>
                </tr>
            </thead>
            <tbody>
                <tr v-for="d in days" :key="d.date">
                    <td>{{ d.date }}</td>
                    <td>{{ d.dau.toLocaleString() }}</td>
                    <td>{{ d.dailySubmissions.toLocaleString() }}</td>
                    <td>{{ d.dailyCoveredVideos.toLocaleString() }}</td>
                </tr>
            </tbody></v-table
        >
        <v-pagination v-if="pages > 1" :length="pages" :model-value="number" @update:model-value="(n) => emit('navigate', '?page=' + n)" />
    </section>
</template>
