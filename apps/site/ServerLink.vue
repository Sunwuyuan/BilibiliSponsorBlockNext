<script setup>
defineProps({ origin: String, chip: { type: Boolean, default: false } });
const serverPage = (origin) => "/servers/?" + new URLSearchParams({ origin });
const hostLabel = (origin) => {
    try {
        return new URL(origin).host;
    } catch {
        return origin;
    }
};
</script>
<template>
    <a v-if="origin" :href="serverPage(origin)" :title="origin" class="cell-nowrap">{{ hostLabel(origin) }}</a>
</template>
