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
const metrics = [
    { title: "提交片段", value: "dailySubmissions" },
    { title: "贡献人数", value: "dau" },
    { title: "新增视频", value: "dailyCoveredVideos" },
];
const metric = ref(metrics[0].value);
const params = new URLSearchParams(location.search);
const until = params.get("until") || "";
const since = params.get("since") || "";
const customSpan = (Date.parse(until) - Date.parse(since)) / dayMs + 1;
const span = Number.isInteger(customSpan) && customSpan >= 1 && customSpan <= 90 ? customSpan : Number(params.get("days")) === 7 ? 7 : 30;
const dateInput = ref(until);
const startInput = ref(since);
const formError = ref("");
function range(date, length, start = "") {
    const next = new URLSearchParams({ days: length });
    if (date) next.set("until", date);
    if (start) next.set("since", start);
    emit("navigate", "?" + next);
}
function applyDates() {
    const length = (Date.parse(dateInput.value) - Date.parse(startInput.value)) / dayMs + 1;
    if (!Number.isInteger(length) || length < 1 || length > 90) {
        formError.value = "请选择 1 至 90 天的日期范围";
        return;
    }
    range(dateInput.value, length, startInput.value);
}
const number = computed(() => {
    return Math.min(requested, pages.value);
});
// Every node reports one row per Beijing calendar day, newest first. Recover
// its snapshot date even when the API clamped the requested page to its last.
function newestDay(report) {
    return Date.parse(report.days[0].date) / dayMs + (report.number - 1) * pageSize;
}
const endDay = computed(() =>
    Number.isFinite(Date.parse(until))
        ? Date.parse(until) / dayMs
        : Math.max(...sources.value.filter((s) => s.report?.days.length).map((s) => newestDay(s.report))) - (number.value - 1) * pageSize,
);
const days = computed(() => {
    const totals = new Map();
    for (const source of sources.value) {
        for (const d of source.days || source.report?.days || []) {
            const day = Date.parse(d.date) / dayMs;
            if (day > endDay.value || day <= endDay.value - span) continue;
            const row = totals.get(d.date) || { date: d.date, dau: 0, dailySubmissions: 0, dailyCoveredVideos: 0 };
            for (const key of ["dau", "dailySubmissions", "dailyCoveredVideos"]) row[key] += Number(d[key]);
            totals.set(d.date, row);
        }
    }
    return [...totals.values()].sort((a, b) => b.date.localeCompare(a.date));
});
const series = computed(() => days.value.slice().reverse());
const peak = computed(() => Math.max(1, ...series.value.map((d) => d[metric.value])));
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
        let nodes = [{ local: true }];
        try {
            const r = await fetch(apiUrl("/api/federation/servers"), { signal: controller.signal });
            if (r.ok) nodes = await r.json();
            else if (r.status !== 404) directoryError.value = true;
        } catch {
            if (controller.signal.aborted) return;
            directoryError.value = true;
        }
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
        // intersect the selected date window.
        await Promise.all(
            sources.value.map(async (s) => {
                if (!s.report?.days.length) return;
                const offset = newestDay(s.report) - endDay.value;
                const first = Math.max(1, Math.floor(offset / pageSize) + 1);
                const last = Math.min(s.report.pages, Math.floor((offset + span - 1) / pageSize) + 1);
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
        <v-row class="metrics" dense>
            <v-col cols="6"
                ><span>累计覆盖视频</span><strong>{{ sum("coveredVideos") }}</strong></v-col
            >
            <v-col cols="6"
                ><span>近 30 天贡献人数合计</span><strong>{{ sum("mau30") }}</strong></v-col
            >
        </v-row>
        <v-progress-linear v-if="loading" indeterminate aria-label="正在汇总服务器数据" />
        <v-alert v-if="directoryError || sources.some((s) => s.error || (!s.local && !s.key))" type="warning"
            >部分数据未取得。<template v-for="s in sources.filter((s) => s.error || (!s.local && !s.key))" :key="s.url"
                ><ServerLink :origin="s.url" /> {{ s.key ? "读取失败" : "等待验签" }} </template
            ><v-btn :disabled="loading" variant="text" @click="refresh">重试</v-btn></v-alert
        >
        <v-sheet border rounded class="pa-4 pa-sm-6 mt-6">
            <div class="section-head mt-0">
                <h2>每日标注</h2>
                <v-btn-toggle
                    :model-value="until ? null : span"
                    density="comfortable"
                    color="primary"
                    @update:model-value="$event && range('', $event)"
                >
                    <v-btn :value="7">7 天</v-btn><v-btn :value="30">30 天</v-btn>
                </v-btn-toggle>
            </div>
            <v-tabs v-model="metric" color="primary" density="compact"
                ><v-tab v-for="m in metrics" :key="m.value" :value="m.value">{{ m.title }}</v-tab></v-tabs
            >
            <figure v-if="series.length" class="my-5" :aria-label="metrics.find((m) => m.value === metric).title">
                <div class="chart-scale">{{ peak.toLocaleString() }}</div>
                <div class="daily-bars">
                    <div v-for="day in series" :key="day.date" class="daily-column" :title="`${day.date} · ${day[metric]}`">
                        <i :style="{ height: (day[metric] / peak) * 100 + '%' }" />
                    </div>
                </div>
                <figcaption class="d-flex justify-space-between text-caption mt-2">
                    <span>{{ series[0].date }}</span
                    ><span>{{ series.at(-1).date }}</span>
                </figcaption>
            </figure>
            <v-empty-state v-else-if="!loading" title="此时段没有数据" />
        </v-sheet>
        <v-expansion-panels flat class="mt-4"
            ><v-expansion-panel :title="until ? `${since} 至 ${until}` : '自定义日期'"
                ><v-expansion-panel-text>
                    <v-form class="d-flex align-center flex-wrap ga-3" @submit.prevent="applyDates"
                        ><v-text-field v-model="startInput" type="date" label="开始日期（北京时间）" /><v-text-field
                            v-model="dateInput"
                            type="date"
                            label="截止日期"
                        /><v-btn type="submit" variant="tonal">应用</v-btn></v-form
                    >
                    <div v-if="formError" role="alert" class="text-error">{{ formError }}</div>
                </v-expansion-panel-text></v-expansion-panel
            ><v-expansion-panel title="每日明细"
                ><v-expansion-panel-text
                    ><v-table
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
                </v-expansion-panel-text></v-expansion-panel
            ></v-expansion-panels
        >
        <v-pagination
            v-if="!until && span === 30 && pages > 1"
            :length="pages"
            :model-value="number"
            @update:model-value="(n) => emit('navigate', '?page=' + n)"
        />
    </section>
</template>
