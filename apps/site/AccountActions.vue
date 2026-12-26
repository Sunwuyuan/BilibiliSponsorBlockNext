<script setup>
import { ref, watch } from "vue";
import { authState, refreshVerifiedUsername, signedPost } from "./auth";

const props = defineProps({ verified: Object, currentName: String });
const emit = defineEmits(["saved", "notice", "logout"]);

const editing = ref(false);
const username = ref(props.currentName || props.verified?.username || "");
const busy = ref(false);
const error = ref("");

watch(
    () => props.currentName || props.verified?.username,
    (next) => {
        if (!editing.value) username.value = next || "";
    },
);

async function saveUsername() {
    if (busy.value || !username.value.trim()) return;
    busy.value = true;
    error.value = "";
    try {
        const session = props.verified;
        const trimmed = username.value.trim();
        const path = "/api/setUsername?" + new URLSearchParams({ username: trimmed });
        const response = await signedPost(path, {});
        if (!response.ok) throw Error((await response.text()).slice(0, 300) || `HTTP ${response.status}`);
        if (props.verified !== session || authState.verified !== session) return;
        await refreshVerifiedUsername(trimmed);
        editing.value = false;
        emit("notice", "公开用户名已更新");
        emit("saved");
    } catch (e) {
        error.value = e.message;
    } finally {
        busy.value = false;
    }
}
</script>
<template>
    <v-card class="pa-4 mb-5">
        <div class="d-flex align-center justify-space-between flex-wrap ga-3">
            <div style="min-width: 0">
                <div class="text-caption text-medium-emphasis">
                    {{ verified.source === "extension" ? "已同步浏览器扩展账户" : "当前私钥会话公钥" }}
                    <template v-if="verified.username"> · {{ verified.username }}</template>
                </div>
                <div class="mono-id">{{ verified.pair.key }}</div>
            </div>
            <div class="d-flex align-center flex-wrap ga-2">
                <slot />
                <v-btn
                    size="small"
                    variant="tonal"
                    color="primary"
                    @click="
                        username = currentName || verified.username || '';
                        error = '';
                        editing = !editing;
                    "
                >
                    {{ editing ? "收起" : "修改用户名" }}
                </v-btn>
                <v-btn size="small" variant="outlined" @click="emit('logout')">
                    {{ verified.source === "extension" ? "断开同步" : "退出" }}
                </v-btn>
            </div>
        </div>

        <v-expand-transition>
            <div v-if="editing">
                <v-divider class="my-3" />
                <v-form class="d-flex align-center flex-wrap ga-3" @submit.prevent="saveUsername">
                    <v-text-field
                        v-model="username"
                        label="公开用户名"
                        maxlength="64"
                        density="compact"
                        required
                        style="max-width: 320px; min-width: 220px"
                    />
                    <v-btn type="submit" color="primary" variant="flat" size="small" :loading="busy" :disabled="!username.trim()">
                        保存
                    </v-btn>
                    <v-btn variant="text" size="small" :disabled="busy" @click="editing = false">取消</v-btn>
                </v-form>
                <v-alert v-if="error" type="error" density="compact" class="mt-3" role="alert">{{ error }}</v-alert>
            </div>
        </v-expand-transition>
    </v-card>
</template>
