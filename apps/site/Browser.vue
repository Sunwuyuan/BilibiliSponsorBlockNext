<script setup>
import { computed, reactive, ref } from "vue";
import RecordLink from "./RecordLink.vue";
import ServerLink from "./ServerLink.vue";
import { mdiContentCopy, mdiArrowLeft, mdiMagnify, mdiSort, mdiPlay } from "@mdi/js";
const { p, origin } = defineProps({ p: Object, origin: String });
const emit = defineEmits(["navigate", "notice"]);
const labels = {
    videoid: "视频 ID",
    username: "用户名",
    userid: "用户公开 ID",
    user: "用户公开 ID",
    uuid: "片段 UUID",
    timesubmitted: "提交时间",
    category: "类型",
    actiontype: "操作",
    length: "时长",
    starttime: "开始",
    endtime: "结束",
    views: "观看",
    votes: "投票",
    hidden: "隐藏",
    shadowhidden: "伪隐藏",
};
const actions = { skip: "跳过", mute: "静音", full: "全片标签", poi: "精彩时刻", chapter: "章节" };
const entities = ["videoid", "username", "userid", "uuid"];
const path = (key, val) => `/${key === "videoid" ? "video" : key}/${encodeURIComponent(val)}/`;
const searchType = ref(p.account_search ? "username" : "videoid"),
    query = ref(p.account_search?.name || ""),
    player = ref(false);
function search() {
    if (query.value?.trim()) emit("navigate", "/browser/?" + new URLSearchParams({ [searchType.value]: query.value.trim() }));
}
async function copy(value) {
    try {
        await navigator.clipboard.writeText(value);
        emit("notice", "已复制");
    } catch {
        emit("notice", "复制失败，请选择文本复制");
    }
}
const params = new URLSearchParams(location.search);
const locationPath = location.pathname;
const filters = reactive({});
const choices = { category: p.categories, actiontype: actions, shadowhidden: { 0: "否", 1: "是" } };
const isMulti = (k) => ["category", "actiontype"].includes(k);
const fields = p.filters.flatMap((k) => (["votes", "views"].includes(k) ? [k + "_min", k + "_max"] : [k]));
for (const k of fields) filters[k] = isMulti(k) ? params.getAll(k) : params.get(k) || "";
function apply() {
    const next = new URLSearchParams();
    for (const [key, val] of Object.entries(filters)) for (const item of [].concat(val || [])) if (item !== "") next.append(key, item);
    emit("navigate", location.pathname + "?" + next);
}
function change(key, value) {
    const next = new URLSearchParams(params);
    if (key === "sort") next.delete("page");
    next.set(key, value);
    return location.pathname + "?" + next;
}
const sort = (key) => change("sort", params.get("sort") === key ? "-" + key : key);
const visibleFilters = ref(fields.some((key) => params.has(key)) ? 0 : undefined);
const allColumns = ref(false);
const secondaryColumns = ["userid", "user", "shadowhidden", "hidden", "actiontype"];
const tableCols = computed(() => p.columns.filter((k) => k in labels && (allColumns.value || !secondaryColumns.includes(k))));
const title = computed(
    () => ({ index: "片段浏览器", video: p.videoid, uuid: "片段详情", username: p.username, userid: p.username || "贡献者" })[p.kind],
);
const videoUrl = computed(
    () =>
        `https://www.bilibili.com/video/${encodeURIComponent(p.videoid)}` +
        (p.target ? `?t=${p.start}#requiredSegment=${encodeURIComponent(p.target.uuid)}` : ""),
);
const playerUrl = computed(
    () =>
        `https://player.bilibili.com/player.html?autoplay=0&${new URLSearchParams(p.videoid.startsWith("av") ? { aid: p.videoid.slice(2) } : { bvid: p.videoid })}`,
);
const short = (v) => (v?.length > 24 ? v.slice(0, 12) + "…" + v.slice(-6) : v);
const cell = (r, k) =>
    k === "actiontype" ? actions[r[k]] || r[k] : ["hidden", "shadowhidden"].includes(k) ? (Number(r[k]) ? "是" : "否") : r[k];
</script>
<template>
    <v-sheet color="transparent">
        <v-btn
            v-if="!['index', 'userid'].includes(p.kind)"
            variant="text"
            size="small"
            class="mb-4"
            href="/browser/"
            :prepend-icon="mdiArrowLeft"
            >片段浏览器</v-btn
        >
        <h1 v-if="p.kind !== 'userid'">{{ title }}</h1>
        <template v-if="p.kind === 'index'"
            ><v-form class="search mt-5" @submit.prevent="search"
                ><v-select
                    v-model="searchType"
                    label="检索方式"
                    :items="entities.map((k) => ({ title: labels[k], value: k }))"
                /><v-text-field
                    v-model="query"
                    :label="searchType === 'videoid' ? 'BV 号、av 号或 B 站视频链接' : labels[searchType]"
                    required
                    clearable
                /><v-btn type="submit" color="primary" size="large" :prepend-icon="mdiMagnify">检索</v-btn></v-form
            ></template
        >
        <section v-if="p.account_search" class="my-4">
            <h2>匹配的账户</h2>
            <v-list v-if="p.account_search.ids.length"
                ><v-list-item v-for="uid in p.account_search.ids" :key="uid" :subtitle="uid"
                    ><a :href="path('userid', uid)">{{ p.account_search.name }}</a></v-list-item
                ></v-list
            >
            <p v-else>没有使用该用户名的账户。</p>
            <v-pagination
                v-if="p.account_search.pages > 1"
                :length="p.account_search.pages"
                :model-value="p.account_search.number"
                @update:model-value="(n) => emit('navigate', change('matches', n))"
            />
        </section>
        <template v-if="p.target"
            ><div class="identifier">
                {{ p.target.uuid }}
                <v-btn size="small" variant="text" :icon="mdiContentCopy" aria-label="复制 UUID" @click="copy(p.target.uuid)" />
            </div>
            <h2>{{ p.target.starttime }} — {{ p.target.endtime }}</h2>
            <p>
                {{ p.target.category }} · {{ actions[p.target.actiontype] }} · 时长 {{ p.target.length
                }}<template v-if="p.target.description"> · {{ p.target.description }}</template>
            </p>
            <v-expansion-panels flat class="my-3"
                ><v-expansion-panel title="片段明细"
                    ><v-expansion-panel-text
                        ><v-list density="compact">
                            <v-list-item title="提交时间" :subtitle="p.target.timesubmitted" /><v-list-item
                                title="视频时长"
                                :subtitle="p.target.duration" />
                            <p>
                                投票 {{ p.target.votes }} · 观看 {{ p.target.views }} · 隐藏 {{ Number(p.target.hidden) ? "是" : "否" }} ·
                                伪隐藏 {{ Number(p.target.shadowhidden) ? "是" : "否" }}{{ Number(p.target.locked) ? " · 已锁定" : "" }}
                            </p>
                            <v-list-item
                                title="客户端"
                                :subtitle="p.target.useragent || '—'" /></v-list></v-expansion-panel-text></v-expansion-panel
            ></v-expansion-panels>
            <v-btn variant="text" :href="path('videoid', p.videoid)">{{ p.videoid }}</v-btn><v-btn
                variant="text"
                :href="path('userid', p.target.userid)"
                >贡献者 {{ p.username || short(p.target.userid) }}</v-btn
            ></template
        >
        <template v-if="p.videoid"
            ><p class="my-4">共 {{ p.submissions }} 个片段 · 已忽略 {{ p.ignored }} 个 · 隐藏 {{ p.hidden }} 个</p>
            <p v-for="[action, category, reason] in p.locks" :key="action + category">
                已锁定{{ actions[action] }} · {{ category }} {{ reason }}
            </p>
            <v-btn variant="tonal" :prepend-icon="mdiPlay" @click="player = !player">{{
                player ? "收起播放器" : "展开播放器"
            }}</v-btn><v-btn variant="text" :href="videoUrl">在 B 站观看 ↗</v-btn
            ><v-expand-transition
                ><v-responsive v-if="player" :aspect-ratio="16 / 9" max-width="840" class="mt-4"
                    ><iframe :src="playerUrl" title="哔哩哔哩视频播放器" allowfullscreen /></v-responsive></v-expand-transition
        ></template>
        <section v-if="p.youtube_bindings?.length" class="my-4">
            <h2>YouTube 搬运关联</h2>
            <div v-for="b in p.youtube_bindings" :key="b.origin + b.uuid">
                <RecordLink
                    :value="b.youtube"
                    :label="b.youtube"
                    :href="'https://www.youtube.com/watch?v=' + encodeURIComponent(b.youtube)"
                    @notice="emit('notice', $event)"
                />
                <RecordLink :value="b.uuid" label="关联 UUID" @notice="emit('notice', $event)" />
                <ServerLink :origin="b.origin" />
                <span v-if="b.cid">CID {{ b.cid }} · </span>{{ b.votes }} 票
            </div>
            <v-pagination
                v-if="p.binding_pages > 1"
                :length="p.binding_pages"
                :model-value="p.binding_page"
                @update:model-value="(n) => emit('navigate', change('bindings', n))"
            />
        </section>
        <template v-if="p.user_submissions != null"
            ><h2 class="mt-8">贡献记录{{ p.vip ? " · VIP" : "" }}</h2>
            <v-row dense class="metrics pt-0"
                ><v-col
                    v-for="[label, value] in [
                        ['提交片段', p.user_submissions],
                        ['观看次数', p.views || 0],
                        ['隐藏片段', p.user_hidden],
                    ]"
                    :key="label"
                    cols="4"
                    ><span>{{ label }}</span
                    ><strong>{{ Number(value).toLocaleString() }}</strong></v-col
                ></v-row
            >
            <v-expansion-panels flat
                ><v-expansion-panel title="忽略记录"
                    ><v-expansion-panel-text
                        >忽略片段 {{ p.user_ignored }}（{{ p.percent_ignored }}%），观看 {{ p.ignored_views }}（{{
                            p.percent_ignored_views
                        }}%）</v-expansion-panel-text
                    ></v-expansion-panel
                ></v-expansion-panels
            >
            <v-alert v-for="w in p.warnings" :key="w" type="warning" class="mt-3">{{ w }}</v-alert></template
        >
        <div class="section-head">
            <h2>{{ p.kind === "index" ? "最近提交" : "片段列表" }}</h2>
            <small>{{ p.updated }}</small>
        </div>
        <v-expansion-panels v-if="fields.length" v-model="visibleFilters" variant="accordion" flat class="mb-4"
            ><v-expansion-panel
                ><v-expansion-panel-title>条件筛选</v-expansion-panel-title
                ><v-expansion-panel-text
                    ><v-form @submit.prevent="apply"
                        ><v-row dense
                            ><v-col v-for="k in fields" :key="k" cols="12" sm="6" md="4"
                                ><v-select
                                    v-if="choices[k]"
                                    v-model="filters[k]"
                                    :label="labels[k]"
                                    :multiple="isMulti(k)"
                                    clearable
                                    :items="Object.entries(choices[k]).map(([value, title]) => ({ value, title }))" /><v-text-field
                                    v-else
                                    v-model="filters[k]"
                                    :type="k.includes('_') ? 'number' : 'text'"
                                    :label="labels[k] || labels[k.split('_')[0]] + (k.endsWith('_min') ? '下限' : '上限')" /></v-col></v-row
                        ><v-btn class="mt-4" type="submit" color="primary">应用筛选</v-btn
                        ><v-btn class="mt-4" variant="text" :href="locationPath">清除</v-btn></v-form
                    ></v-expansion-panel-text
                ></v-expansion-panel
            ></v-expansion-panels
        >
        <v-switch
            v-if="p.columns.some((k) => secondaryColumns.includes(k))"
            v-model="allColumns"
            label="显示全部列"
            density="compact"
            hide-details
            color="primary" />
        <v-table density="comfortable" class="records"
            ><thead>
                <tr>
                    <th v-if="origin">来源服务器</th>
                    <th v-for="k in tableCols" :key="k">
                        <v-btn
                            size="small"
                            variant="text"
                            :href="sort(k)"
                            :append-icon="params.get('sort')?.replace('-', '') === k ? mdiSort : undefined"
                            >{{ labels[k] }}</v-btn
                        >
                    </th>
                </tr>
            </thead>
            <tbody>
                <tr v-for="r in p.records" :key="(r.origin || origin) + r.uuid">
                    <td v-if="origin"><ServerLink :origin="r.origin || origin" /></td>
                    <td v-for="k in tableCols" :key="k" :title="k === 'category' ? r.description : undefined">
                        <template v-if="entities.includes(k) && r[k]"
                            ><v-btn
                                variant="text"
                                size="small"
                                :href="k === 'username' ? path('userid', r.userid) : path(k, r[k])"
                                :title="r[k]"
                                >{{ short(r[k]) }}</v-btn
                            ><v-btn
                                variant="text"
                                size="x-small"
                                :icon="mdiContentCopy"
                                :aria-label="'复制' + labels[k]"
                                @click="copy(r[k])"
                            /><v-btn
                                v-if="k === 'videoid'"
                                variant="text"
                                size="x-small"
                                :href="'https://www.bilibili.com/video/' + encodeURIComponent(r[k])"
                                >B 站 ↗</v-btn
                            ></template
                        ><template v-else
                            >{{ cell(r, k) ?? "—"
                            }}<small v-if="k === 'votes'"
                                >{{ Number(r.locked) ? " · 已锁定" : "" }}{{ r.vip ? " · VIP" : ""
                                }}{{ r.votes <= -2 ? " · 已忽略" : "" }}</small
                            ></template
                        >
                    </td>
                </tr>
                <tr v-if="!p.records.length">
                    <td :colspan="tableCols.length">没有符合条件的片段</td>
                </tr>
            </tbody></v-table
        ><v-pagination
            v-if="p.pages > 1"
            class="mt-4"
            :model-value="p.number"
            :length="p.pages"
            :total-visible="5"
            @update:model-value="(n) => emit('navigate', change('page', n))"
    /></v-sheet>
</template>
