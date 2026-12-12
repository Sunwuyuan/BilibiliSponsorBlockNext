<script setup>
import { apiOrigin, apiUrl } from "./api";
import { computed, nextTick, ref, watch } from "vue";
import { sign } from "./federationKey";
const props = defineProps({ verified: Object, categoryActions: Object, categories: Object });
const emit = defineEmits(["saved", "notice"]);
const operation = ref("submit"),
    video = ref(""),
    cid = ref(""),
    duration = ref(""),
    start = ref(""),
    end = ref("");
const uuid = ref(""),
    username = ref(""),
    vote = ref(1),
    busy = ref(false),
    error = ref("");
const category = ref(""),
    action = ref(""),
    youtube = ref("");
const expanded = ref(),
    panel = ref(null);
async function voteOn(record) {
    uuid.value = record.data.uuid;
    video.value = record.data.video;
    operation.value = record.kind === "port" ? "portVote" : "vote";
    vote.value = 1;
    expanded.value = 0;
    await nextTick();
    panel.value?.$el.scrollIntoView({ block: "center" });
}
defineExpose({ voteOn });
const categoryChoices = computed(() =>
    Object.keys(props.categoryActions || {}).map((value) => ({ value, title: props.categories?.[value] || value })),
);
const labels = { skip: "跳过", mute: "静音", full: "全片标签", poi: "精彩时刻" };
const actionChoices = computed(() =>
    (props.categoryActions?.[category.value] || []).map((value) => ({ value, title: labels[value] || value })),
);
watch(
    categoryChoices,
    (choices) => {
        if (!choices.some((c) => c.value === category.value)) category.value = choices[0]?.value || "";
    },
    { immediate: true },
);
watch(
    actionChoices,
    (choices) => {
        if (!choices.some((c) => c.value === action.value)) action.value = choices[0]?.value || "";
    },
    { immediate: true },
);
function submission() {
    const from = action.value === "full" ? 0 : Number(start.value);
    const to = ["full", "poi"].includes(action.value) ? from : Number(end.value);
    return {
        videoID: video.value.trim(),
        ...(cid.value && { cid: cid.value.trim() }),
        videoDuration: Number(duration.value),
        segments: [{ segment: [from, to], category: category.value, actionType: action.value }],
    };
}
watch(operation, () => {
    vote.value = 1;
    error.value = "";
});
async function send() {
    if (busy.value) return;
    busy.value = true;
    error.value = "";
    try {
        let path, body;
        if (operation.value === "submit") {
            path = "/api/skipSegments";
            body = submission();
        } else if (operation.value === "port") {
            path = "/api/portVideo";
            body = {
                bvID: video.value.trim(),
                ytbID: youtube.value.trim(),
                biliDuration: Number(duration.value),
                ...(cid.value && { cid: cid.value.trim() }),
            };
        } else if (operation.value === "portVote") {
            path = "/api/votePort";
            body = { bvID: video.value.trim(), UUID: uuid.value.trim(), type: vote.value };
        } else if (operation.value === "vote") {
            path = "/api/voteOnSponsorTime";
            body = { UUID: uuid.value.trim(), ...(vote.value === "category" ? { category: category.value } : { type: vote.value }) };
        } else {
            path = "/api/setUsername?" + new URLSearchParams({ username: username.value });
            body = {};
        }
        const { pair } = props.verified;
        const proof = { key: pair.key, time: Date.now(), nonce: crypto.randomUUID() };
        const sig = await sign(pair, "request", { ...proof, origin: apiOrigin, method: "POST", path, body });
        const header = btoa(JSON.stringify({ ...proof, sig }))
            .replace(/=/g, "")
            .replace(/\+/g, "-")
            .replace(/\//g, "_");
        const response = await fetch(apiUrl(path), {
            method: "POST",
            redirect: "error",
            headers: { "Content-Type": "application/json", "X-BSB-Auth": header },
            body: JSON.stringify(body),
        });
        if (!response.ok) throw Error((await response.text()).slice(0, 500) || `HTTP ${response.status}`);
        emit("notice", "操作已提交");
        emit("saved");
    } catch (e) {
        error.value = e.message;
    } finally {
        busy.value = false;
    }
}
</script>
<template>
    <v-expansion-panels ref="panel" v-model="expanded" class="my-4"
        ><v-expansion-panel title="账户操作"
            ><v-expansion-panel-text>
                <p class="text-break mb-3">操作账户 {{ verified.user }}</p>
                <form @submit.prevent="send">
                    <v-select
                        v-model="operation"
                        label="操作"
                        :items="[
                            { title: '提交片段', value: 'submit' },
                            { title: '投票', value: 'vote' },
                            { title: '修改用户名', value: 'name' },
                            { title: '关联 YouTube 视频', value: 'port' },
                            { title: '搬运关联投票', value: 'portVote' },
                        ]"
                    />
                    <v-text-field
                        v-if="['submit', 'port', 'portVote'].includes(operation)"
                        v-model="video"
                        label="BV 号"
                        required
                        pattern="BV[0-9A-Za-z]{10}"
                    />
                    <template v-if="operation === 'submit' || operation === 'port'">
                        <v-text-field v-if="operation === 'port'" v-model="youtube" label="YouTube 视频 ID 或链接" required />
                        <v-text-field v-model="cid" label="分 P CID（多分 P 视频必填）" pattern="[1-9][0-9]*" />
                        <v-text-field v-model="duration" label="视频时长（秒）" type="number" min="0.001" step="any" required />
                    </template>
                    <template v-if="operation === 'vote' || operation === 'portVote'">
                        <v-text-field v-model="uuid" :label="operation === 'vote' ? '片段 UUID' : '关联 UUID'" required />
                        <v-select
                            v-model="vote"
                            label="投票方式"
                            :items="[
                                { title: '赞成', value: 1 },
                                { title: '反对', value: 0 },
                                { title: '撤销投票', value: 20 },
                                ...(operation === 'vote' ? [{ title: '调整分类', value: 'category' }] : []),
                            ]"
                        />
                    </template>
                    <v-select
                        v-if="operation === 'submit' || (operation === 'vote' && vote === 'category')"
                        v-model="category"
                        label="片段分类"
                        :items="categoryChoices"
                    />
                    <template v-if="operation === 'submit'">
                        <v-select v-model="action" label="片段操作" :items="actionChoices" />
                        <v-text-field
                            v-if="action !== 'full'"
                            v-model="start"
                            :label="action === 'poi' ? '标记时间（秒）' : '开始时间（秒）'"
                            type="number"
                            min="0"
                            step="any"
                            required
                        />
                        <v-text-field
                            v-if="!['full', 'poi'].includes(action)"
                            v-model="end"
                            label="结束时间（秒）"
                            type="number"
                            :min="Number(start)"
                            step="any"
                            required
                        />
                    </template>
                    <v-text-field v-if="operation === 'name'" v-model="username" label="新用户名" maxlength="64" required />
                    <v-alert v-if="error" type="error" role="alert">{{ error }}</v-alert>
                    <v-btn type="submit" color="primary" :loading="busy" :disabled="busy || (operation === 'submit' && !action)"
                        >提交操作</v-btn
                    >
                </form>
            </v-expansion-panel-text></v-expansion-panel
        ></v-expansion-panels
    >
</template>
