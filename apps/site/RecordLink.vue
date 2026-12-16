<script setup>
import { mdiContentCopy, mdiOpenInNew } from "@mdi/js";
const props = defineProps({ value: String, href: String, label: String, external: Boolean });
const emit = defineEmits(["notice"]);
async function copy() {
    try {
        await navigator.clipboard.writeText(props.value);
        emit("notice", "已复制" + props.label);
    } catch {
        emit("notice", "复制失败，请手动选择文本复制");
    }
}
</script>
<template>
    <span class="d-inline-flex align-center ga-1 flex-wrap" style="min-width: 0">
        <a
            v-if="href"
            :href="href"
            :title="value"
            :target="external ? '_blank' : undefined"
            :rel="external ? 'noopener noreferrer' : undefined"
            class="mono-id"
            >{{ label }}<v-icon v-if="external" :icon="mdiOpenInNew" size="12" class="ms-1"
        /></a>
        <span v-else :title="value" class="mono-id">{{ label }}</span>
        <v-btn variant="text" size="x-small" density="comfortable" :icon="mdiContentCopy" :aria-label="'复制' + label" @click="copy" />
    </span>
</template>
