<script setup>
import { mdiContentCopy } from "@mdi/js";
const props = defineProps({ value: String, href: String, label: String });
const emit = defineEmits(["notice"]);
async function copy() {
    try {
        await navigator.clipboard.writeText(props.value);
        emit("notice", "已复制" + props.label);
    } catch {
        emit("notice", "复制失败，请选择文本复制");
    }
}
</script>
<template>
    <span class="text-break"
        ><a v-if="href" :href="href" :title="value">{{ label }}</a
        ><span v-else :title="value">{{ label }}</span>
        <v-btn variant="text" size="x-small" :icon="mdiContentCopy" :aria-label="'复制' + label" @click="copy" />
    </span>
</template>
