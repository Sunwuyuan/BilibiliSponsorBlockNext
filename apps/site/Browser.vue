<script setup>
import { computed, reactive, ref } from "vue";
import { apiOrigin } from "./api";
import { authState, signedPost } from "./auth";
import RecordLink from "./RecordLink.vue";
import ServerLink from "./ServerLink.vue";
import {
    mdiContentCopy,
    mdiDotsHorizontal,
    mdiFilterVariant,
    mdiLockOutline,
    mdiMagnify,
    mdiOpenInNew,
    mdiPlay,
    mdiSort,
    mdiThumbDownOutline,
    mdiThumbUpOutline,
    mdiUndoVariant,
} from "@mdi/js";

const { p, origin } = defineProps({ p: Object, origin: String });
const emit = defineEmits(["navigate", "notice", "login"]);
const labels = {
    uuid: "片段 ID",
    videoid: "视频 ID",
    username: "用户名",
    userid: "用户公开 ID",
    user: "用户公开 ID",
    timesubmitted: "提交时间",
    category: "分类",
    actiontype: "处理动作",
    length: "时长",
    starttime: "开始时间",
    endtime: "结束时间",
    views: "跳过次数",
    votes: "票数",
    hidden: "隐藏",
    shadowhidden: "受限隐藏",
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
        emit("notice", "复制失败，请手动选择文本复制");
    }
}

const params = new URLSearchParams(location.search);
const locationPath = location.pathname;
const filters = reactive({});
const choices = { category: p.categories, actiontype: actions, shadowhidden: { 0: "否", 1: "是" } };
const isMulti = (k) => ["category", "actiontype"].includes(k);
const fields = p.filters.flatMap((k) => (["votes", "views"].includes(k) ? [k + "_min", k + "_max"] : [k]));
for (const k of fields) filters[k] = isMulti(k) ? params.getAll(k) : params.get(k) || "";

const activeFilterCount = computed(
    () => fields.filter((k) => (Array.isArray(filters[k]) ? filters[k].length > 0 : String(filters[k] ?? "") !== "")).length,
);
const filterOpen = ref(fields.some((key) => params.has(key)));

function apply() {
    const next = new URLSearchParams();
    if (params.has("sort")) next.set("sort", params.get("sort"));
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

const allColumns = ref(false);
const secondaryColumns = ["userid", "user", "shadowhidden", "hidden", "actiontype"];
const tableCols = computed(() => {
    const visible = p.columns.filter((k) => k in labels && (allColumns.value || !secondaryColumns.includes(k)));
    if (visible.includes("uuid")) {
        return ["uuid", ...visible.filter((k) => k !== "uuid")];
    }
    return visible;
});

const title = computed(
    () =>
        ({ index: "片段浏览器", video: `视频 ${p.videoid}`, uuid: "片段详情", username: p.username, userid: p.username || "贡献者" })[
            p.kind
        ],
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

function formatEntityLabel(key, value) {
    if (!value) return "";
    if (key === "uuid") {
        return allColumns.value ? (value.length > 20 ? value.slice(0, 10) + "…" + value.slice(-6) : value) : value.slice(0, 8);
    }
    if (key === "userid" || key === "user") {
        return value.length > 16 ? value.slice(0, 8) + "…" : value;
    }
    return value.length > 22 ? value.slice(0, 10) + "…" + value.slice(-6) : value;
}

const short = (v) => (v?.length > 20 ? v.slice(0, 8) + "…" + v.slice(-4) : v);
const cell = (r, k) =>
    k === "actiontype" ? actions[r[k]] || r[k] : ["hidden", "shadowhidden"].includes(k) ? (Number(r[k]) ? "是" : "否") : r[k];

const targetPrimaryOrigin = computed(() => p.target_origin || origin || apiOrigin);
const targetPeerOrigins = computed(() => {
    const list = p.target_origins?.length ? p.target_origins : [targetPrimaryOrigin.value];
    return [...new Set(list.filter(Boolean))];
});
const targetStatusText = computed(() => {
    if (!p.target) return "";
    const parts = [];
    if (Number(p.target.locked)) parts.push("已锁定");
    if (Number(p.target.hidden)) parts.push("已隐藏");
    if (Number(p.target.shadowhidden)) parts.push("受限隐藏");
    if (Number(p.target.votes) <= -2) parts.push("低票忽略");
    return parts.length ? parts.join(" · ") : "正常生效";
});

const categoryEntries = computed(() => Object.entries(p.categories || {}));

// Interactive voting state (segment votes & YouTube port votes)
const votingBusy = reactive({});
const userSegmentVote = reactive({});
const voteDeltas = reactive({});
const portVotingBusy = reactive({});
const portVoteDeltas = reactive({});

function displayedVotes(record) {
    const base = Number(record?.votes ?? 0);
    const delta = voteDeltas[record?.uuid] || 0;
    return Number.isFinite(base) ? base + delta : record?.votes;
}

function requireLogin() {
    if (authState.verified) return true;
    emit("notice", "请先登录账户（支持直接连接浏览器扩展）");
    emit("login");
    return false;
}

async function postVoteWithFallback(path, payload, nodeOrigin) {
    if (nodeOrigin && nodeOrigin !== apiOrigin) {
        try {
            const res = await signedPost(path, payload, nodeOrigin);
            if (res.status !== 404 && res.status !== 405) return res;
        } catch {
            // Fall back to local primary node when remote peer is a read-only bridge
        }
    }
    return signedPost(path, payload, apiOrigin);
}

async function castSegmentVote(record, type) {
    if (!record?.uuid || !requireLogin()) return;
    if (votingBusy[record.uuid]) return;
    const prevVote = userSegmentVote[record.uuid];
    const effectiveType = prevVote === type ? 20 : type;
    const nodeOrigin = record.origin || origin || apiOrigin;

    votingBusy[record.uuid] = true;
    try {
        const res = await postVoteWithFallback("/api/voteOnSponsorTime", { UUID: record.uuid, type: effectiveType }, nodeOrigin);
        if (!res.ok) {
            const msg = (await res.text()).slice(0, 180) || `HTTP ${res.status}`;
            throw Error(msg);
        }

        let delta = voteDeltas[record.uuid] || 0;
        if (prevVote === 1) delta -= 1;
        else if (prevVote === 0) delta += 1;

        if (effectiveType === 1) {
            delta += 1;
            userSegmentVote[record.uuid] = 1;
            emit("notice", "已提交赞成票");
        } else if (effectiveType === 0) {
            delta -= 1;
            userSegmentVote[record.uuid] = 0;
            emit("notice", "已提交反对票");
        } else {
            delete userSegmentVote[record.uuid];
            emit("notice", "已撤销投票");
        }
        voteDeltas[record.uuid] = delta;
    } catch (e) {
        emit("notice", `投票失败：${e.message}`);
    } finally {
        votingBusy[record.uuid] = false;
    }
}

async function castCategoryVote(record, categoryKey) {
    if (!record?.uuid || !categoryKey || !requireLogin()) return;
    if (votingBusy[record.uuid]) return;
    const nodeOrigin = record.origin || origin || apiOrigin;

    votingBusy[record.uuid] = true;
    try {
        const res = await postVoteWithFallback("/api/voteOnSponsorTime", { UUID: record.uuid, category: categoryKey }, nodeOrigin);
        if (!res.ok) {
            const msg = (await res.text()).slice(0, 180) || `HTTP ${res.status}`;
            throw Error(msg);
        }
        const label = p.categories?.[categoryKey] || categoryKey;
        emit("notice", `已提交分类更正建议：${label}`);
    } catch (e) {
        emit("notice", `分类投票失败：${e.message}`);
    } finally {
        votingBusy[record.uuid] = false;
    }
}

async function castPortVote(binding, type) {
    if (!binding?.uuid || !p.videoid?.startsWith("BV") || !requireLogin()) return;
    if (portVotingBusy[binding.uuid]) return;
    const nodeOrigin = binding.origin || origin || apiOrigin;

    portVotingBusy[binding.uuid] = true;
    try {
        const res = await postVoteWithFallback("/api/votePort", { UUID: binding.uuid, bvID: p.videoid, type }, nodeOrigin);
        if (!res.ok) {
            const msg = (await res.text()).slice(0, 180) || `HTTP ${res.status}`;
            throw Error(msg);
        }
        portVoteDeltas[binding.uuid] = (portVoteDeltas[binding.uuid] || 0) + (type === 1 ? 1 : type === 0 ? -1 : 0);
        emit("notice", type === 1 ? "已对搬运关联投赞成票" : "已对搬运关联投反对票");
    } catch (e) {
        emit("notice", `投票失败：${e.message}`);
    } finally {
        portVotingBusy[binding.uuid] = false;
    }
}
</script>
<template>
    <div>
        <div v-if="p.kind !== 'userid'" class="page-header">
            <h1>{{ title }}</h1>
        </div>

        <!-- Index Search Card -->
        <v-card v-if="p.kind === 'index'" class="pa-4 mb-6">
            <v-form class="search-grid" @submit.prevent="search">
                <v-select v-model="searchType" label="检索字段" :items="entities.map((k) => ({ title: labels[k], value: k }))" />
                <v-text-field
                    v-model="query"
                    :label="searchType === 'videoid' ? 'BV 号、av 号或哔哩哔哩视频链接' : labels[searchType]"
                    required
                    clearable
                />
                <v-btn type="submit" color="primary" height="48" class="px-6" :prepend-icon="mdiMagnify">检索</v-btn>
            </v-form>
        </v-card>

        <!-- Username Account Matches Card -->
        <v-card v-if="p.account_search" class="mb-6">
            <v-card-item>
                <v-card-title class="text-subtitle-1 font-weight-bold">匹配「{{ p.account_search.name }}」的账户</v-card-title>
            </v-card-item>
            <v-divider />
            <v-list v-if="p.account_search.ids.length" density="comfortable">
                <v-list-item v-for="uid in p.account_search.ids" :key="uid" :href="path('userid', uid)" :title="p.account_search.name">
                    <template #subtitle>
                        <span class="mono-id">{{ uid }}</span>
                    </template>
                </v-list-item>
            </v-list>
            <div v-else class="pa-5 text-medium-emphasis text-body-2">未找到使用该用户名的贡献者账户。</div>
            <template v-if="p.account_search.pages > 1">
                <v-divider />
                <div class="pa-3 d-flex justify-center">
                    <v-pagination
                        :length="p.account_search.pages"
                        :model-value="p.account_search.number"
                        @update:model-value="(n) => emit('navigate', change('matches', n))"
                    />
                </div>
            </template>
        </v-card>

        <!-- Single Segment Detail Card (/uuid/...) -->
        <v-card v-if="p.target" class="pa-5 mb-6">
            <div class="d-flex align-center justify-space-between flex-wrap ga-2 mb-3">
                <div class="d-flex align-center flex-wrap ga-2 text-body-2">
                    <strong>{{ p.target.category }}</strong>
                    <span class="text-medium-emphasis">· {{ actions[p.target.actiontype] || p.target.actiontype }}</span>
                    <v-chip v-if="Number(p.target.locked)" size="x-small" color="warning" :prepend-icon="mdiLockOutline">已锁定</v-chip>
                    <v-chip v-if="Number(p.target.hidden)" size="x-small" color="error">已隐藏</v-chip>
                    <v-chip v-if="Number(p.target.shadowhidden)" size="x-small" color="error" variant="outlined">受限隐藏</v-chip>
                </div>
                <div class="d-flex align-center ga-1">
                    <code class="mono-id text-medium-emphasis">{{ p.target.uuid }}</code>
                    <v-btn size="x-small" variant="text" :icon="mdiContentCopy" aria-label="复制 UUID" @click="copy(p.target.uuid)" />
                </div>
            </div>

            <div class="text-h5 font-weight-bold tabular-nums mb-2">
                {{ p.target.starttime }} — {{ p.target.endtime }}
                <span class="text-body-2 text-medium-emphasis font-weight-regular ms-2">（时长 {{ p.target.length }}）</span>
            </div>
            <p v-if="p.target.description" class="text-body-2 text-medium-emphasis mb-4">{{ p.target.description }}</p>

            <v-divider class="my-4" />

            <dl class="kv-grid mb-4">
                <div class="kv-item">
                    <dt>所属服务器</dt>
                    <dd>
                        <ServerLink :origin="targetPrimaryOrigin" />
                    </dd>
                </div>
                <div v-if="targetPeerOrigins.length > 1" class="kv-item">
                    <dt>同步收录节点</dt>
                    <dd class="d-flex flex-wrap ga-x-3 ga-y-1">
                        <ServerLink v-for="srv in targetPeerOrigins" :key="srv" :origin="srv" />
                    </dd>
                </div>
                <div class="kv-item">
                    <dt>所属视频</dt>
                    <dd>
                        <RecordLink
                            :value="p.videoid"
                            :label="p.videoid"
                            :href="path('videoid', p.videoid)"
                            @notice="emit('notice', $event)"
                        />
                    </dd>
                </div>
                <div class="kv-item">
                    <dt>贡献者</dt>
                    <dd>
                        <RecordLink
                            :value="p.target.userid"
                            :label="p.username || formatEntityLabel('userid', p.target.userid)"
                            :href="path('userid', p.target.userid)"
                            @notice="emit('notice', $event)"
                        />
                    </dd>
                </div>
                <div class="kv-item">
                    <dt>提交时间</dt>
                    <dd class="tabular-nums">{{ p.target.timesubmitted }}</dd>
                </div>
                <div class="kv-item">
                    <dt>视频总时长</dt>
                    <dd class="tabular-nums">{{ p.target.duration ?? "—" }}{{ p.target.duration_local ? "（本站同分 P 记录）" : "" }}</dd>
                </div>
                <div class="kv-item">
                    <dt>票数 / 跳过次数</dt>
                    <dd class="tabular-nums">
                        {{ displayedVotes(p.target) }} 票 · {{ p.target.views == null ? "—" : `${p.target.views} 次` }}
                    </dd>
                </div>
                <div class="kv-item">
                    <dt>状态 / 提交客户端</dt>
                    <dd>{{ targetStatusText }} · {{ p.target.useragent || "未知客户端" }}</dd>
                </div>
            </dl>

            <v-divider class="mb-4" />

            <!-- Segment Voting & Navigation Toolbar -->
            <div class="d-flex align-center justify-space-between flex-wrap ga-3">
                <div class="d-flex align-center flex-wrap ga-2">
                    <v-btn
                        size="small"
                        :variant="userSegmentVote[p.target.uuid] === 1 ? 'flat' : 'tonal'"
                        :color="userSegmentVote[p.target.uuid] === 1 ? 'primary' : undefined"
                        :prepend-icon="mdiThumbUpOutline"
                        :loading="votingBusy[p.target.uuid]"
                        @click="castSegmentVote(p.target, 1)"
                    >
                        赞成
                    </v-btn>
                    <v-btn
                        size="small"
                        :variant="userSegmentVote[p.target.uuid] === 0 ? 'flat' : 'tonal'"
                        :color="userSegmentVote[p.target.uuid] === 0 ? 'error' : undefined"
                        :prepend-icon="mdiThumbDownOutline"
                        :loading="votingBusy[p.target.uuid]"
                        @click="castSegmentVote(p.target, 0)"
                    >
                        反对
                    </v-btn>
                    <v-btn
                        v-if="userSegmentVote[p.target.uuid] != null"
                        size="small"
                        variant="text"
                        :prepend-icon="mdiUndoVariant"
                        :disabled="votingBusy[p.target.uuid]"
                        @click="castSegmentVote(p.target, 20)"
                    >
                        撤销投票
                    </v-btn>
                    <v-menu v-if="categoryEntries.length" location="bottom start">
                        <template #activator="{ props: menuProps }">
                            <v-btn v-bind="menuProps" size="small" variant="outlined" :disabled="votingBusy[p.target.uuid]">
                                建议更正分类
                            </v-btn>
                        </template>
                        <v-list density="compact" max-height="320">
                            <v-list-item
                                v-for="[catKey, catLabel] in categoryEntries"
                                :key="catKey"
                                :title="catLabel"
                                @click="castCategoryVote(p.target, catKey)"
                            />
                        </v-list>
                    </v-menu>
                </div>

                <div class="d-flex flex-wrap ga-2">
                    <v-btn variant="outlined" size="small" :prepend-icon="mdiPlay" @click="player = !player">
                        {{ player ? "收起播放器" : "内嵌预览" }}
                    </v-btn>
                    <v-btn variant="text" size="small" :href="videoUrl" target="_blank" rel="noopener" :append-icon="mdiOpenInNew">
                        在哔哩哔哩定位播放
                    </v-btn>
                </div>
            </div>

            <v-expand-transition>
                <v-responsive v-if="player" :aspect-ratio="16 / 9" max-width="860" class="mt-4">
                    <iframe :src="playerUrl" title="哔哩哔哩视频播放器" allowfullscreen />
                </v-responsive>
            </v-expand-transition>
        </v-card>

        <!-- Video Summary & Embedded Player Card (/video/...) -->
        <v-card v-if="p.videoid && p.kind === 'video'" class="pa-5 mb-6">
            <div class="d-flex align-center justify-space-between flex-wrap ga-3">
                <div class="d-flex align-center flex-wrap ga-3 text-body-2 tabular-nums">
                    <span>
                        有效片段 <strong>{{ p.submissions }}</strong>
                    </span>
                    <span class="text-medium-emphasis">· 已忽略 {{ p.ignored }}</span>
                    <span class="text-medium-emphasis">· 已隐藏 {{ p.hidden }}</span>
                </div>
                <div class="d-flex flex-wrap ga-2">
                    <v-btn variant="tonal" color="primary" size="small" :prepend-icon="mdiPlay" @click="player = !player">
                        {{ player ? "收起播放器" : "内嵌播放器" }}
                    </v-btn>
                    <v-btn variant="outlined" size="small" :href="videoUrl" target="_blank" rel="noopener" :append-icon="mdiOpenInNew">
                        在哔哩哔哩观看
                    </v-btn>
                </div>
            </div>

            <div v-if="p.locks?.length" class="mt-4 d-flex flex-column ga-2">
                <v-alert
                    v-for="[action, category, reason] in p.locks"
                    :key="action + category"
                    type="info"
                    density="compact"
                    :icon="mdiLockOutline"
                >
                    已锁定「{{ actions[action] || action }} · {{ category }}」<template v-if="reason">：{{ reason }}</template>
                </v-alert>
            </div>

            <v-expand-transition>
                <v-responsive v-if="player" :aspect-ratio="16 / 9" max-width="860" class="mt-4">
                    <iframe :src="playerUrl" title="哔哩哔哩视频播放器" allowfullscreen />
                </v-responsive>
            </v-expand-transition>
        </v-card>

        <!-- YouTube Port Bindings Card -->
        <v-card v-if="p.youtube_bindings?.length" class="mb-6">
            <v-card-item>
                <v-card-title class="text-subtitle-1 font-weight-bold">YouTube 搬运关联记录</v-card-title>
            </v-card-item>
            <v-divider />
            <div class="table-scroll">
                <v-table density="compact">
                    <thead>
                        <tr>
                            <th>关联 UUID</th>
                            <th>YouTube 视频 ID</th>
                            <th>分 P CID</th>
                            <th class="text-end">票数</th>
                            <th>来源节点</th>
                            <th v-if="p.videoid?.startsWith('BV')" class="text-end">投票</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="b in p.youtube_bindings" :key="b.origin + b.uuid">
                            <td>
                                <RecordLink :value="b.uuid" :label="b.uuid.slice(0, 8)" @notice="emit('notice', $event)" />
                            </td>
                            <td>
                                <RecordLink
                                    :value="b.youtube"
                                    :label="b.youtube"
                                    :href="'https://www.youtube.com/watch?v=' + encodeURIComponent(b.youtube)"
                                    external
                                    @notice="emit('notice', $event)"
                                />
                            </td>
                            <td class="cell-nowrap">{{ b.cid || "默认" }}</td>
                            <td class="text-end cell-nowrap">{{ Number(b.votes || 0) + (portVoteDeltas[b.uuid] || 0) }} 票</td>
                            <td><ServerLink :origin="b.origin || origin" /></td>
                            <td v-if="p.videoid?.startsWith('BV')" class="text-end cell-nowrap">
                                <div class="d-inline-flex align-center ga-1">
                                    <v-btn
                                        variant="text"
                                        size="x-small"
                                        density="comfortable"
                                        :icon="mdiThumbUpOutline"
                                        title="赞成此搬运关联"
                                        :loading="portVotingBusy[b.uuid]"
                                        @click="castPortVote(b, 1)"
                                    />
                                    <v-btn
                                        variant="text"
                                        size="x-small"
                                        density="comfortable"
                                        :icon="mdiThumbDownOutline"
                                        title="反对此搬运关联"
                                        :disabled="portVotingBusy[b.uuid]"
                                        @click="castPortVote(b, 0)"
                                    />
                                </div>
                            </td>
                        </tr>
                    </tbody>
                </v-table>
            </div>
            <template v-if="p.binding_pages > 1">
                <v-divider />
                <div class="pa-3 d-flex justify-center">
                    <v-pagination
                        :length="p.binding_pages"
                        :model-value="p.binding_page"
                        @update:model-value="(n) => emit('navigate', change('bindings', n))"
                    />
                </div>
            </template>
        </v-card>

        <!-- Contributor Stats Summary -->
        <template v-if="p.user_submissions != null">
            <div class="d-flex align-center ga-2 mb-3">
                <h2>贡献统计</h2>
                <v-chip v-if="p.vip" color="warning" size="x-small">VIP</v-chip>
            </div>
            <div class="metrics-strip mb-6">
                <div>
                    <div class="metric-label">提交片段总数</div>
                    <div class="stat-value">{{ Number(p.user_submissions).toLocaleString("zh-CN") }}</div>
                </div>
                <div>
                    <div class="metric-label">累计跳过次数{{ p.views_partial ? "（仅本站）" : "" }}</div>
                    <div class="stat-value">
                        {{ p.views_partial && p.views == null ? "—" : Number(p.views || 0).toLocaleString("zh-CN") }}
                    </div>
                </div>
                <div>
                    <div class="metric-label">隐藏片段数</div>
                    <div class="stat-value">{{ Number(p.user_hidden).toLocaleString("zh-CN") }}</div>
                </div>
                <div>
                    <div class="metric-label">低票忽略片段</div>
                    <div class="stat-value">
                        {{ Number(p.user_ignored).toLocaleString("zh-CN") }}
                        <span class="text-caption text-medium-emphasis font-weight-regular">（{{ p.percent_ignored }}%）</span>
                    </div>
                </div>
            </div>
            <v-alert v-for="w in p.warnings" :key="w" type="warning" class="mb-4">{{ w }}</v-alert>
        </template>

        <!-- Segment Records Card -->
        <v-card>
            <v-card-item>
                <v-card-title class="text-subtitle-1 font-weight-bold">
                    {{ p.kind === "index" ? "最近提交片段" : p.kind === "uuid" ? "同视频全部片段" : "标注片段列表" }}
                </v-card-title>
                <v-card-subtitle v-if="p.updated">查询时间（北京时间）：{{ p.updated }}</v-card-subtitle>
                <v-card-subtitle v-if="p.target?.views === null || p.records.some((r) => r.views === null)">
                    联邦节点未提供的跳过次数和视频总时长显示为「—」。
                </v-card-subtitle>
                <template #append>
                    <div class="d-flex align-center flex-wrap ga-3">
                        <v-switch
                            v-if="p.columns.some((k) => secondaryColumns.includes(k))"
                            v-model="allColumns"
                            label="完整字段"
                            density="compact"
                            hide-details
                            color="primary"
                        />
                        <v-btn
                            v-if="fields.length"
                            size="small"
                            :variant="filterOpen || activeFilterCount ? 'tonal' : 'outlined'"
                            :color="activeFilterCount ? 'primary' : undefined"
                            :prepend-icon="mdiFilterVariant"
                            @click="filterOpen = !filterOpen"
                        >
                            筛选{{ activeFilterCount ? `（${activeFilterCount}）` : "" }}
                        </v-btn>
                    </div>
                </template>
            </v-card-item>

            <v-expand-transition>
                <div v-if="fields.length && filterOpen">
                    <v-divider />
                    <div class="pa-4">
                        <v-form @submit.prevent="apply">
                            <v-row dense>
                                <v-col v-for="k in fields" :key="k" cols="12" sm="6" md="3">
                                    <v-select
                                        v-if="choices[k]"
                                        v-model="filters[k]"
                                        :label="labels[k]"
                                        :multiple="isMulti(k)"
                                        density="compact"
                                        clearable
                                        :items="Object.entries(choices[k]).map(([value, title]) => ({ value, title }))"
                                    />
                                    <v-text-field
                                        v-else
                                        v-model="filters[k]"
                                        density="compact"
                                        :type="k.includes('_') ? 'number' : 'text'"
                                        :label="labels[k] || labels[k.split('_')[0]] + (k.endsWith('_min') ? '下限' : '上限')"
                                    />
                                </v-col>
                            </v-row>
                            <div class="d-flex align-center ga-2 mt-3">
                                <v-btn type="submit" color="primary" size="small">应用筛选</v-btn>
                                <v-btn variant="text" size="small" :href="locationPath">清除条件</v-btn>
                            </div>
                        </v-form>
                    </div>
                </div>
            </v-expand-transition>

            <v-divider />

            <div class="table-scroll">
                <v-table hover density="comfortable" class="records">
                    <thead>
                        <tr>
                            <th v-for="k in tableCols" :key="k">
                                <v-btn
                                    size="small"
                                    variant="text"
                                    :href="sort(k)"
                                    :append-icon="params.get('sort')?.replace('-', '') === k ? mdiSort : undefined"
                                >
                                    {{ labels[k] }}
                                </v-btn>
                            </th>
                            <th v-if="origin">来源节点</th>
                            <th class="text-end">投票</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="r in p.records" :key="(r.origin || origin) + r.uuid">
                            <td v-for="k in tableCols" :key="k" :title="k === 'category' ? r.description : undefined" class="cell-nowrap">
                                <template v-if="entities.includes(k) && r[k]">
                                    <div class="d-inline-flex align-center ga-1">
                                        <a
                                            :href="k === 'username' ? path('userid', r.userid) : path(k, r[k])"
                                            :title="r[k]"
                                            :class="k === 'username' ? 'font-weight-medium' : 'mono-id'"
                                        >
                                            {{ formatEntityLabel(k, r[k]) }}
                                        </a>
                                        <v-btn
                                            variant="text"
                                            size="x-small"
                                            density="comfortable"
                                            :icon="mdiContentCopy"
                                            :aria-label="'复制' + labels[k]"
                                            @click="copy(r[k])"
                                        />
                                        <v-btn
                                            v-if="k === 'videoid'"
                                            variant="text"
                                            size="x-small"
                                            density="comfortable"
                                            :icon="mdiOpenInNew"
                                            title="在哔哩哔哩打开"
                                            :href="'https://www.bilibili.com/video/' + encodeURIComponent(r[k])"
                                            target="_blank"
                                            rel="noopener"
                                        />
                                    </div>
                                </template>
                                <template v-else-if="k === 'votes'">
                                    <div class="d-inline-flex align-center ga-1">
                                        <span>{{ displayedVotes(r) ?? "—" }}</span>
                                        <v-chip v-if="Number(r.locked)" size="x-small" color="warning">锁定</v-chip>
                                        <v-chip v-if="Number(displayedVotes(r)) <= -2" size="x-small" variant="outlined">忽略</v-chip>
                                    </div>
                                </template>
                                <template v-else>{{ cell(r, k) ?? "—" }}</template>
                            </td>

                            <td v-if="origin" class="cell-nowrap">
                                <ServerLink :origin="r.origin || origin" />
                            </td>

                            <td class="text-end cell-nowrap">
                                <div v-if="r.uuid" class="d-inline-flex align-center ga-0">
                                    <v-btn
                                        variant="text"
                                        size="x-small"
                                        density="comfortable"
                                        :icon="mdiThumbUpOutline"
                                        :color="userSegmentVote[r.uuid] === 1 ? 'primary' : undefined"
                                        title="赞成"
                                        aria-label="赞成"
                                        :loading="votingBusy[r.uuid]"
                                        @click="castSegmentVote(r, 1)"
                                    />
                                    <v-btn
                                        variant="text"
                                        size="x-small"
                                        density="comfortable"
                                        :icon="mdiThumbDownOutline"
                                        :color="userSegmentVote[r.uuid] === 0 ? 'error' : undefined"
                                        title="反对"
                                        aria-label="反对"
                                        :disabled="votingBusy[r.uuid]"
                                        @click="castSegmentVote(r, 0)"
                                    />
                                    <v-menu v-if="categoryEntries.length || userSegmentVote[r.uuid] != null" location="bottom end">
                                        <template #activator="{ props: menuProps }">
                                            <v-btn
                                                v-bind="menuProps"
                                                variant="text"
                                                size="x-small"
                                                density="comfortable"
                                                :icon="mdiDotsHorizontal"
                                                title="更多投票操作"
                                                aria-label="更多投票操作"
                                                :disabled="votingBusy[r.uuid]"
                                            />
                                        </template>
                                        <v-list density="compact" max-height="300">
                                            <v-list-item
                                                v-if="userSegmentVote[r.uuid] != null"
                                                title="撤销我的投票"
                                                :prepend-icon="mdiUndoVariant"
                                                @click="castSegmentVote(r, 20)"
                                            />
                                            <v-divider v-if="userSegmentVote[r.uuid] != null && categoryEntries.length" />
                                            <v-list-subheader v-if="categoryEntries.length">建议更正分类</v-list-subheader>
                                            <v-list-item
                                                v-for="[catKey, catLabel] in categoryEntries"
                                                :key="catKey"
                                                :title="catLabel"
                                                @click="castCategoryVote(r, catKey)"
                                            />
                                        </v-list>
                                    </v-menu>
                                </div>
                            </td>
                        </tr>
                        <tr v-if="!p.records.length">
                            <td :colspan="tableCols.length + (origin ? 2 : 1)" class="text-center text-medium-emphasis py-8">
                                没有符合当前条件的片段记录
                            </td>
                        </tr>
                    </tbody>
                </v-table>
            </div>

            <template v-if="p.pages > 1">
                <v-divider />
                <div class="pa-3 d-flex justify-center">
                    <v-pagination
                        :model-value="p.number"
                        :length="p.pages"
                        :total-visible="5"
                        @update:model-value="(n) => emit('navigate', change('page', n))"
                    />
                </div>
            </template>
        </v-card>
    </div>
</template>
