<script setup>
import { computed, ref } from "vue";
import { mdiCalendarRange } from "@mdi/js";

const props = defineProps({ page: Object });
const emit = defineEmits(["navigate"]);
const dayMs = 86400000;
const metrics = [
    { title: "提交片段数", value: "dailySubmissions" },
    { title: "活跃贡献人数", value: "dau" },
    { title: "新增覆盖视频", value: "dailyCoveredVideos" },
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
const showCustomRange = ref(Boolean(until));

function range(date, length, start = "") {
    const next = new URLSearchParams({ days: length });
    if (date) next.set("until", date);
    if (start) next.set("since", start);
    emit("navigate", "?" + next);
}
function applyDates() {
    const length = (Date.parse(dateInput.value) - Date.parse(startInput.value)) / dayMs + 1;
    if (!Number.isInteger(length) || length < 1 || length > 90) {
        formError.value = "日期跨度需在 1 至 90 天之间。";
        return;
    }
    formError.value = "";
    range(dateInput.value, length, startInput.value);
}
const series = computed(() => props.page.days.slice().reverse());
const peak = computed(() => Math.max(1, ...series.value.map((d) => d[metric.value])));
const periodSum = computed(() => series.value.reduce((acc, d) => acc + Number(d[metric.value] || 0), 0));
</script>
<template>
    <section>
        <div class="page-header">
            <div>
                <h1>社区统计</h1>
                <p class="page-subtitle">按北京时间汇总本地及联邦节点的覆盖视频规模与每日提交变化。</p>
            </div>
        </div>

        <div class="metrics-strip mb-6" style="grid-template-columns: repeat(auto-fit, minmax(180px, 1fr))">
            <div v-if="page.summary.totalSubmissions != null">
                <div class="metric-label">累计有效片段</div>
                <div class="stat-value">{{ page.summary.totalSubmissions?.toLocaleString("zh-CN") ?? "—" }}</div>
            </div>
            <div>
                <div class="metric-label">累计覆盖视频</div>
                <div class="stat-value">{{ page.summary.coveredVideos?.toLocaleString("zh-CN") ?? "—" }}</div>
            </div>
            <div>
                <div class="metric-label">近 30 天贡献人次</div>
                <div class="stat-value">{{ page.summary.mau30?.toLocaleString("zh-CN") ?? "—" }}</div>
            </div>
            <div>
                <div class="metric-label">当前区间合计 / 单日峰值</div>
                <div class="stat-value">
                    {{ periodSum.toLocaleString("zh-CN") }}
                    <span class="text-body-2 text-medium-emphasis font-weight-regular">/ {{ peak.toLocaleString("zh-CN") }}</span>
                </div>
            </div>
        </div>

        <v-card class="mb-6">
            <v-card-item>
                <v-card-title class="text-subtitle-1 font-weight-bold">每日趋势</v-card-title>
                <v-card-subtitle v-if="until">{{ since }} 至 {{ until }}</v-card-subtitle>
                <v-card-subtitle v-else>最近 {{ span }} 天</v-card-subtitle>
                <template #append>
                    <div class="d-flex align-center flex-wrap ga-2">
                        <v-btn-toggle
                            :model-value="until ? null : span"
                            density="compact"
                            variant="outlined"
                            divided
                            color="primary"
                            @update:model-value="$event && range('', $event)"
                        >
                            <v-btn :value="7" size="small">7 天</v-btn>
                            <v-btn :value="30" size="small">30 天</v-btn>
                        </v-btn-toggle>
                        <v-btn
                            size="small"
                            :variant="showCustomRange || until ? 'tonal' : 'outlined'"
                            :color="until ? 'primary' : undefined"
                            :prepend-icon="mdiCalendarRange"
                            @click="showCustomRange = !showCustomRange"
                        >
                            自定义日期
                        </v-btn>
                    </div>
                </template>
            </v-card-item>

            <v-expand-transition>
                <div v-if="showCustomRange">
                    <v-divider />
                    <div class="px-4 py-3">
                        <v-form class="d-flex align-center flex-wrap ga-3" @submit.prevent="applyDates">
                            <v-text-field
                                v-model="startInput"
                                type="date"
                                label="开始日期（北京时间）"
                                density="compact"
                                style="max-width: 210px"
                            />
                            <v-text-field v-model="dateInput" type="date" label="截止日期" density="compact" style="max-width: 210px" />
                            <v-btn type="submit" color="primary" size="small">应用范围</v-btn>
                            <v-btn v-if="until" variant="text" size="small" @click="range('', 30)">恢复 30 天</v-btn>
                        </v-form>
                        <v-alert v-if="formError" type="error" density="compact" class="mt-2">{{ formError }}</v-alert>
                    </div>
                </div>
            </v-expand-transition>

            <v-tabs v-model="metric" color="primary" density="compact" class="px-4">
                <v-tab v-for="m in metrics" :key="m.value" :value="m.value">{{ m.title }}</v-tab>
            </v-tabs>
            <v-divider />

            <div class="pa-5">
                <figure v-if="series.length" :aria-label="metrics.find((m) => m.value === metric).title">
                    <div class="chart-scale">单日峰值：{{ peak.toLocaleString("zh-CN") }}</div>
                    <div class="daily-bars">
                        <div
                            v-for="day in series"
                            :key="day.date"
                            class="daily-column"
                            :title="`${day.date}：${day[metric].toLocaleString('zh-CN')}`"
                        >
                            <i :style="{ height: (day[metric] / peak) * 100 + '%' }" />
                        </div>
                    </div>
                    <figcaption class="d-flex justify-space-between text-caption text-medium-emphasis mt-2 tabular-nums">
                        <span>{{ series[0].date }}</span>
                        <span>{{ series.at(-1).date }}</span>
                    </figcaption>
                </figure>
                <v-empty-state v-else title="所选时间范围内无统计记录" />
            </div>
        </v-card>

        <v-card>
            <v-card-item>
                <v-card-title class="text-subtitle-1 font-weight-bold">每日明细</v-card-title>
            </v-card-item>
            <v-divider />
            <div class="table-scroll">
                <v-table hover density="comfortable">
                    <thead>
                        <tr>
                            <th>日期（北京时间）</th>
                            <th class="text-end">活跃贡献人数</th>
                            <th class="text-end">提交片段数</th>
                            <th class="text-end">新增覆盖视频</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="d in page.days" :key="d.date">
                            <td class="cell-nowrap">{{ d.date }}</td>
                            <td class="text-end cell-nowrap">{{ d.dau.toLocaleString("zh-CN") }}</td>
                            <td class="text-end cell-nowrap">{{ d.dailySubmissions.toLocaleString("zh-CN") }}</td>
                            <td class="text-end cell-nowrap">{{ d.dailyCoveredVideos.toLocaleString("zh-CN") }}</td>
                        </tr>
                    </tbody>
                </v-table>
            </div>
            <template v-if="!until && span === 30 && page.pages > 1">
                <v-divider />
                <div class="pa-3 d-flex justify-center">
                    <v-pagination
                        :length="page.pages"
                        :model-value="page.number"
                        @update:model-value="(n) => emit('navigate', '?page=' + n)"
                    />
                </div>
            </template>
        </v-card>
    </section>
</template>
