<script setup>
import { computed, ref } from "vue";

const props = defineProps({ page: Object });
const emit = defineEmits(["navigate"]);
const dayMs = 86400000;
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
const series = computed(() => props.page.days.slice().reverse());
const peak = computed(() => Math.max(1, ...series.value.map((d) => d[metric.value])));
</script>
<template>
    <section>
        <h1>社区数据</h1>
        <v-row class="metrics" dense>
            <v-col cols="6"
                ><span>累计覆盖视频</span><strong>{{ page.summary.coveredVideos?.toLocaleString("zh-CN") ?? "—" }}</strong></v-col
            >
            <v-col cols="6"
                ><span>近 30 天贡献人数合计</span><strong>{{ page.summary.mau30?.toLocaleString("zh-CN") ?? "—" }}</strong></v-col
            >
        </v-row>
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
                    <span>{{ series[0].date }}</span><span>{{ series.at(-1).date }}</span>
                </figcaption>
            </figure>
            <v-empty-state v-else title="此时段没有数据" />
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
                            <tr v-for="d in page.days" :key="d.date">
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
            v-if="!until && span === 30 && page.pages > 1"
            :length="page.pages"
            :model-value="page.number"
            @update:model-value="(n) => emit('navigate', '?page=' + n)"
        />
    </section>
</template>
