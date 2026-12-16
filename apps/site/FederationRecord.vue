<script setup>
import RecordLink from "./RecordLink.vue";
import { mdiOpenInNew } from "@mdi/js";

defineProps({ record: Object, categories: Object, changed: Array });
const emit = defineEmits(["notice"]);
const actions = { skip: "跳过", mute: "静音", full: "全片标签", poi: "精彩时刻", chapter: "章节" };
const operations = {
    derived: "旧 ID 派生公钥绑定",
    link: "历史身份关联（已停用）",
    segment: "片段标注变更",
    withdraw: "撤回片段标注",
    name: "更新公开用户名",
    port: "YouTube 搬运关联",
    unport: "撤回搬运关联",
};
const fields = {
    votes: "票数",
    category: "分类",
    action: "处理动作",
    start: "开始时间",
    end: "结束时间",
    cid: "分 P",
    video: "哔哩哔哩视频",
    youtube: "YouTube 视频",
};
const short = (v) => (v?.length > 20 ? v.slice(0, 10) + "…" + v.slice(-6) : v);
</script>
<template>
    <div class="py-1 d-flex flex-column ga-1">
        <div class="d-flex align-center flex-wrap ga-2">
            <span class="text-body-2 font-weight-medium">{{ operations[record.kind] || record.kind }}</span>
            <span v-if="changed?.length" class="text-caption text-medium-emphasis">
                · 变更：{{ changed.map((k) => fields[k] || k).join("、") }}
            </span>
        </div>

        <template v-if="record.kind === 'segment'">
            <div class="text-body-2 text-medium-emphasis">
                {{ categories?.[record.data.category] || record.data.category }} · {{ actions[record.data.action] || record.data.action }}
                <template v-if="record.data.action !== 'full'">
                    · {{ record.data.start }}<template v-if="record.data.action !== 'poi'">–{{ record.data.end }}</template> 秒
                </template>
                · {{ record.data.votes }} 票
            </div>
            <div class="d-flex align-center flex-wrap ga-3 text-caption">
                <RecordLink
                    :value="record.data.video"
                    :label="record.data.video"
                    :href="'/video/' + encodeURIComponent(record.data.video) + '/'"
                    @notice="emit('notice', $event)"
                />
                <RecordLink
                    v-if="record.data.uuid"
                    :value="record.data.uuid"
                    :label="'UUID ' + short(record.data.uuid)"
                    :href="'/uuid/' + encodeURIComponent(record.data.uuid) + '/'"
                    @notice="emit('notice', $event)"
                />
                <a
                    :href="
                        'https://www.bilibili.com/video/' +
                        encodeURIComponent(record.data.video) +
                        '/?t=' +
                        Math.floor(record.data.start) +
                        '#requiredSegment=' +
                        encodeURIComponent(record.data.uuid)
                    "
                    target="_blank"
                    rel="noopener"
                >
                    在哔哩哔哩定位播放 <v-icon :icon="mdiOpenInNew" size="12" />
                </a>
            </div>
        </template>

        <template v-else-if="record.kind === 'port'">
            <div class="d-flex align-center flex-wrap ga-3 text-caption">
                <RecordLink
                    :value="record.data.video"
                    :label="record.data.video"
                    :href="'/video/' + encodeURIComponent(record.data.video) + '/'"
                    @notice="emit('notice', $event)"
                />
                <RecordLink
                    :value="record.data.youtube"
                    :label="'YouTube · ' + record.data.youtube"
                    :href="'https://www.youtube.com/watch?v=' + encodeURIComponent(record.data.youtube)"
                    external
                    @notice="emit('notice', $event)"
                />
                <span
                    ><template v-if="record.data.cid">CID {{ record.data.cid }} · </template>{{ record.data.votes }} 票</span
                >
            </div>
            <RecordLink
                v-if="record.data.uuid"
                :value="record.data.uuid"
                :label="'关联 UUID ' + short(record.data.uuid)"
                @notice="emit('notice', $event)"
            />
        </template>

        <template v-else>
            <div class="d-flex align-center flex-wrap ga-3 text-caption">
                <RecordLink
                    v-if="record.kind === 'unport' && record.data.uuid"
                    :value="record.data.uuid"
                    :label="'关联 UUID ' + short(record.data.uuid)"
                    @notice="emit('notice', $event)"
                />
                <RecordLink
                    v-else-if="record.data.uuid"
                    :value="record.data.uuid"
                    :label="'片段 UUID ' + short(record.data.uuid)"
                    :href="'/uuid/' + encodeURIComponent(record.data.uuid) + '/'"
                    @notice="emit('notice', $event)"
                />
                <RecordLink
                    v-if="record.data.key"
                    :value="record.data.key"
                    :label="'公钥 ' + short(record.data.key)"
                    :href="'/pubkey/' + encodeURIComponent(record.data.key) + '/'"
                    @notice="emit('notice', $event)"
                />
                <RecordLink
                    v-if="record.kind === 'name' && record.data.name"
                    :value="record.data.name"
                    :label="record.data.name"
                    :href="'/userid/' + encodeURIComponent(record.user) + '/'"
                    @notice="emit('notice', $event)"
                />
                <span v-else-if="record.kind === 'name'" class="text-medium-emphasis">已清除用户名</span>
            </div>
        </template>
    </div>
</template>
