<script setup>
import RecordLink from "./RecordLink.vue";
defineProps({ record: Object, categories: Object, canVote: Boolean, changed: Array });
const emit = defineEmits(["notice", "vote"]);
const actions = { skip: "跳过", mute: "静音", full: "全片标签", poi: "精彩时刻", chapter: "章节" };
const operations = {
    derived: "旧 ID 派生公钥",
    link: "历史身份关联（已停用）",
    segment: "片段变更",
    withdraw: "撤回片段",
    name: "修改用户名",
    port: "YouTube 搬运关联",
    unport: "撤回 YouTube 关联",
};
const fields = {
    votes: "票数",
    category: "分类",
    action: "片段操作",
    start: "开始时间",
    end: "结束时间",
    cid: "分 P",
    video: "B 站视频",
    youtube: "YouTube 视频",
};
</script>
<template>
    <div>{{ operations[record.kind] || record.kind }}</div>
    <div v-if="changed?.length">更新了{{ changed.map((k) => fields[k] || k).join("、") }}</div>
    <template v-if="record.kind === 'segment'">
        <div>
            {{ categories?.[record.data.category] || record.data.category }} · {{ actions[record.data.action] || record.data.action }}
            <template v-if="record.data.action !== 'full'">
                · {{ record.data.start }}<template v-if="record.data.action !== 'poi'">–{{ record.data.end }}</template> 秒</template
            >
            · {{ record.data.votes }} 票
        </div>
        <RecordLink
            :value="record.data.video"
            :label="record.data.video"
            :href="record.origin + '/video/' + encodeURIComponent(record.data.video) + '/'"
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
            >在 B 站播放</a
        >
    </template>
    <template v-if="record.kind === 'port'">
        <RecordLink
            :value="record.data.video"
            :label="record.data.video"
            :href="record.origin + '/video/' + encodeURIComponent(record.data.video) + '/'"
            @notice="emit('notice', $event)"
        />
        <RecordLink
            :value="record.data.youtube"
            :label="'YouTube · ' + record.data.youtube"
            :href="'https://www.youtube.com/watch?v=' + encodeURIComponent(record.data.youtube)"
            @notice="emit('notice', $event)"
        />
        <div>
            <template v-if="record.data.cid">CID {{ record.data.cid }} · </template>{{ record.data.votes }} 票
        </div>
    </template>
    <RecordLink
        v-if="record.kind === 'port' || record.kind === 'unport'"
        :value="record.data.uuid"
        label="关联 UUID"
        @notice="emit('notice', $event)"
    />
    <RecordLink
        v-else-if="record.data.uuid"
        :value="record.data.uuid"
        label="片段 UUID"
        :href="record.origin + '/uuid/' + encodeURIComponent(record.data.uuid) + '/'"
        @notice="emit('notice', $event)"
    />
    <v-btn v-if="canVote && ['segment', 'port'].includes(record.kind)" variant="text" size="small" @click="emit('vote', record)"
        >投票</v-btn
    >
    <RecordLink
        v-if="record.data.key"
        :value="record.data.key"
        label="公钥"
        :href="record.origin + '/userid/' + encodeURIComponent(record.user) + '/'"
        @notice="emit('notice', $event)"
    />
    <RecordLink
        v-if="record.kind === 'name' && record.data.name"
        :value="record.data.name"
        :label="record.data.name"
        :href="record.origin + '/userid/' + encodeURIComponent(record.user) + '/'"
        @notice="emit('notice', $event)"
    />
    <span v-else-if="record.kind === 'name'">已清除用户名</span>
</template>
