<script setup>
import { computed, onUnmounted, ref, watch } from "vue";
import { mdiRefresh } from "@mdi/js";
import AccountActions from "./AccountActions.vue";
import { authState, saveAccountToExtension, signedPost } from "./auth";
import { apiOrigin } from "./api";

const emit = defineEmits(["login", "logout", "notice"]);
const account = computed(() => authState.verified);
const sections = {
    submissions: "片段提交",
    votes: "片段投票",
    categories: "分类建议",
    ports: "搬运关联",
    portVotes: "关联投票",
};
const kind = ref("submissions");
const page = ref(1);
const more = ref(false);
const records = ref([]);
const loading = ref(false);
const saving = ref(false);
const error = ref("");
const pendingVote = ref("");
const confirming = ref("");
const isPort = computed(() => ["ports", "portVotes"].includes(kind.value));
const isVote = computed(() => ["votes", "portVotes"].includes(kind.value));
const isContribution = computed(() => ["submissions", "ports"].includes(kind.value));
const canImport = computed(() => authState.extensionState?.supportsAccountImport && account.value?.source === "key");
let generation = 0;
onUnmounted(() => generation++);

function time(seconds) {
    const whole = Math.floor(seconds);
    const pad = (n) => String(n).padStart(2, "0");
    return `${whole >= 3600 ? Math.floor(whole / 3600) + ":" : ""}${pad(Math.floor(whole / 60) % 60)}:${pad(whole % 60)}`;
}
const date = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" });

async function save() {
    if (saving.value) return;
    saving.value = true;
    try {
        await saveAccountToExtension();
        emit("notice", "已写入扩展，网页已切换到扩展签名");
    } catch (e) {
        emit("notice", e.message);
    } finally {
        saving.value = false;
    }
}

async function load(number = 1) {
    const current = account.value;
    const request = ++generation;
    records.value = [];
    confirming.value = "";
    more.value = false;
    error.value = "";
    page.value = number;
    loading.value = false;
    if (!current) return;
    if (current.source === "extension" && !authState.extensionState?.supportsActivity) {
        error.value = "当前扩展或站点不支持个人记录。请更新扩展后在官网打开，或切换至私钥登录。";
        return;
    }
    loading.value = true;
    try {
        const path = `/api/myActivity?kind=${kind.value}&page=${number}`;
        const res = await signedPost(path, {}, apiOrigin, false);
        if (res.status === 401) throw Error("账户验证失败，请重新登录。");
        if ([404, 405].includes(res.status)) throw Error("当前节点不提供个人记录，请在提交或投票的主站打开。");
        if (!res.ok) throw Error(`记录加载失败（HTTP ${res.status}）`);
        const data = await res.json();
        if (generation !== request || current !== account.value) return;
        if (data.user !== current.user || !Array.isArray(data.records)) throw Error("身份校验未通过，请重新登录。");
        if (!data.records.length && number > 1) return load(number - 1);
        records.value = data.records;
        more.value = data.more;
    } catch (e) {
        if (generation === request) error.value = e.message;
    } finally {
        if (generation === request) loading.value = false;
    }
}
watch([account, () => account.value?.user, kind], () => load(), { immediate: true });

async function undo(row) {
    if (pendingVote.value || confirming.value !== row.uuid) return;
    pendingVote.value = row.uuid;
    const request = generation;
    try {
        const payload = { UUID: row.uuid, type: 20 };
        if (isPort.value) payload.bvID = row.video;
        const res = await signedPost(
            isPort.value ? "/api/votePort" : "/api/voteOnSponsorTime",
            payload,
            apiOrigin,
            false,
        );
        if (!res.ok) throw Error(`撤销失败（HTTP ${res.status}）`);
        if (request !== generation) return;
        await load(page.value);
        if (!error.value && generation === request + 1)
            emit(
                "notice",
                records.value.some((item) => item.uuid === row.uuid) ? "该票仍然有效，服务器未接受撤销" : "已撤销投票",
            );
    } catch (e) {
        if (generation === request) emit("notice", e.message);
    } finally {
        pendingVote.value = "";
        confirming.value = "";
    }
}
</script>

<template>
    <section class="mine">
        <header class="d-flex align-center justify-space-between flex-wrap ga-3 mb-5">
            <h1>我的</h1>
            <a v-if="account" :href="`/pubkey/${account.pair.key}/`">查看公开贡献档案</a>
        </header>
        <div v-if="!account">
            <p class="mb-4">登录后可以查看自己的提交、分类建议和投票，也可以撤销投票。</p>
            <v-btn color="primary" variant="flat" @click="emit('login')">登录账户</v-btn>
        </div>
        <template v-else>
            <AccountActions :verified="account" @notice="emit('notice', $event)" @logout="emit('logout')">
                <v-btn size="small" variant="text" @click="emit('login')">切换账户</v-btn>
                <v-btn v-if="canImport" :loading="saving" size="small" color="primary" variant="flat" @click="save"
                    >写入浏览器扩展</v-btn
                >
                <v-btn
                    v-else-if="account.source === 'key' && !authState.extensionDetected"
                    size="small"
                    variant="text"
                    href="/install/"
                    >安装扩展</v-btn
                >
            </AccountActions>
            <p v-if="account.source === 'key' && authState.extensionDetected && !canImport" class="mb-4 text-body-2">
                写入账户需要使用新版扩展，并在官网打开此页。
            </p>
            <div class="history">
                <div class="d-flex align-center">
                    <v-tabs v-model="kind" color="primary" class="flex-grow-1" show-arrows density="comfortable">
                        <v-tab v-for="(name, id) in sections" :key="id" :value="id">{{ name }}</v-tab>
                    </v-tabs>
                    <v-btn
                        :icon="mdiRefresh"
                        aria-label="刷新记录"
                        title="刷新记录"
                        variant="text"
                        size="small"
                        :disabled="loading || !!pendingVote"
                        @click="load(page)"
                    />
                </div>
                <v-divider />
                <div role="status" v-if="loading" class="pa-5">正在读取记录…</div>
                <div v-else-if="error" role="alert" class="pa-5">
                    {{ error }} <v-btn variant="text" size="small" @click="load(page)">重试</v-btn>
                </div>
                <p v-else-if="!records.length" class="pa-5 text-medium-emphasis">
                    {{ isContribution ? "本地及已同步的数据中" : "当前节点" }}还没有你的{{ sections[kind] }}记录。
                </p>
                <ul v-else>
                    <li v-for="row in records" :key="row.uuid">
                        <div>
                            <a
                                :href="
                                    isPort
                                        ? `/video/${encodeURIComponent(row.video)}/`
                                        : `/uuid/${encodeURIComponent(row.uuid)}/`
                                "
                                >{{ row.title || row.video }}</a
                            >
                            <template v-if="row.part > 1"> · P{{ row.part }}</template>
                            <span v-if="isPort" class="ml-2">YouTube · {{ row.youtube }}</span>
                            <span v-else class="ml-2"
                                >{{ time(row.start)
                                }}<template v-if="row.end > row.start"> – {{ time(row.end) }}</template> ·
                                {{ row.category }}</span
                            >
                            <div class="text-body-2 text-medium-emphasis mt-1">
                                <template v-if="row.title">{{ row.video }} · </template
                                ><template v-if="row.at">{{ date.format(row.at) }} · </template>得分 {{ row.score
                                }}<template v-if="kind === 'submissions' && row.views != null">
                                    · 跳过 {{ row.views }} 次</template
                                >
                                <template v-if="row.hidden"> · 已隐藏</template
                                ><template v-else-if="row.score <= -2"> · 低票忽略</template>
                                <template v-if="isContribution"> · {{ row.origin || apiOrigin }}</template>
                            </div>
                        </div>
                        <div v-if="isVote" class="d-flex align-center flex-wrap ga-2">
                            <template v-if="confirming === row.uuid">
                                撤销这次投票？
                                <v-btn variant="text" size="small" :disabled="!!pendingVote" @click="confirming = ''"
                                    >取消</v-btn
                                >
                                <v-btn variant="outlined" size="small" :loading="!!pendingVote" @click="undo(row)"
                                    >确认撤销</v-btn
                                >
                            </template>
                            <template v-else>
                                {{ row.choice === 1 ? "准确" : "有误" }}
                                <v-btn
                                    variant="text"
                                    size="small"
                                    :disabled="!!pendingVote"
                                    @click="confirming = row.uuid"
                                    >撤销投票</v-btn
                                >
                            </template>
                        </div>
                        <span v-else-if="row.suggestion">建议改为「{{ row.suggestion }}」</span>
                        <a
                            v-else
                            :href="`https://www.bilibili.com/video/${encodeURIComponent(row.video)}?p=${row.part || 1}&t=${Math.floor(row.start)}`"
                            target="_blank"
                            rel="noopener noreferrer"
                            >播放视频 ↗</a
                        >
                    </li>
                </ul>
                <div v-if="page > 1 || more" class="d-flex align-center justify-end ga-3 pa-3">
                    <v-btn size="small" variant="text" :disabled="loading || page === 1" @click="load(page - 1)"
                        >上一页</v-btn
                    >
                    第 {{ page }} 页
                    <v-btn size="small" variant="text" :disabled="loading || !more" @click="load(page + 1)"
                        >下一页</v-btn
                    >
                </div>
            </div>
            <p class="text-caption text-medium-emphasis mt-3">
                <template v-if="isContribution"
                    >包含本站记录和已同步到本站的各节点公开记录，重复记录只显示一次。</template
                >
                <template v-else
                    >各节点不共享个人{{ isVote ? "投票" : "分类建议" }}明细，此处显示本站保存的记录。<template
                        v-if="isVote"
                        >已撤销的投票不在列表中。</template
                    ></template
                >
            </p>
        </template>
    </section>
</template>

<style scoped>
.mine {
    max-width: 940px;
    margin-inline: auto;
}
.history {
    background: rgb(var(--v-theme-surface));
    border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
    border-radius: 8px;
    overflow: hidden;
}
.v-tabs {
    min-width: 0;
}
ul {
    list-style: none;
    padding: 0;
}
li {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 10px;
    padding: 16px 20px;
    font-variant-numeric: tabular-nums;
    overflow-wrap: anywhere;
}
li + li {
    border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
}
@media (max-width: 600px) {
    li {
        padding: 14px;
        align-items: flex-start;
        flex-direction: column;
    }
}
</style>
