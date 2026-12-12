<script setup>
defineProps({ origin: String });
const serverPage = (origin) => "/servers/?" + new URLSearchParams({ origin });
</script>
<template>
    <a v-if="origin" :href="serverPage(origin)">{{ origin }}</a>
</template>
