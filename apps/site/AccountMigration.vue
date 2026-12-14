<script setup>
import { apiOrigin, apiUrl } from "./api";
import { ref } from "vue";
import { deriveLegacyKey } from "./federationKey";

const emit = defineEmits(["close", "verified", "notice"]);
const secret = ref(""),
    busy = ref(false),
    error = ref(""),
    result = ref(null);
async function confirm() {
    if (busy.value || !secret.value || result.value) return;
    busy.value = true;
    error.value = "";
    try {
        const { key, privateKey, seedHex } = await deriveLegacyKey(secret.value);
        const response = await fetch(apiUrl("/api/federation/auth"), {
            method: "POST",
            redirect: "error",
            cache: "no-store",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ s: secret.value }),
        });
        if (response.status === 404) {
            throw Error(`${apiOrigin} 找不到账户迁移接口（HTTP 404）。请确认该节点已启用联邦服务。`);
        }
        if (!response.ok) throw Error(`迁移失败（HTTP ${response.status}）`);
        const data = await response.json();
        if (data.key !== key) throw Error("节点返回的公钥与本地派生结果不一致。");
        secret.value = "";
        result.value = { key, seedHex };
        emit("verified", { user: data.user, pair: { key, privateKey } });
    } catch (e) {
        error.value = e.message;
    } finally {
        busy.value = false;
    }
}
async function copy(value, label) {
    try {
        await navigator.clipboard.writeText(value);
        emit("notice", "已复制" + label);
    } catch {
        emit("notice", "复制失败，请选择文本复制");
    }
}
</script>
<template>
    <v-dialog
        :model-value="true"
        :persistent="busy"
        max-width="560"
        aria-labelledby="migration-title"
        @update:model-value="
            (open) => {
                if (!open && !busy) emit('close');
            }
        "
    >
        <v-card
            ><v-card-title id="migration-title">{{ result ? "账户迁移成功" : "账户迁移" }}</v-card-title>
            <form v-if="!result" @submit.prevent="confirm">
                <v-card-text
                    ><v-text-field
                        v-model="secret"
                        label="旧私有 ID"
                        type="password"
                        hint="点击确认后提交至当前节点。"
                        persistent-hint
                        autocomplete="off"
                        autofocus
                        :readonly="busy"
                    />
                    <v-alert v-if="error" type="error" role="alert">{{ error }}</v-alert>
                </v-card-text>
                <v-card-actions
                    ><v-btn :disabled="busy" @click="emit('close')">取消</v-btn
                    ><v-btn type="submit" color="primary" :disabled="!secret || busy" :loading="busy">确认</v-btn></v-card-actions
                >
            </form>
            <template v-else>
                <v-card-text>
                    <div
                        v-for="[label, value] in [
                            ['公钥', result.key],
                            ['私钥', result.seedHex],
                        ]"
                        :key="label"
                        class="mb-3"
                    >
                        <div class="d-flex align-center justify-space-between">
                            <strong>{{ label }}</strong><v-btn size="small" variant="text" @click="copy(value, label)"
                                >复制{{ label }}</v-btn
                            >
                        </div>
                        <code class="text-break">{{ value }}</code>
                    </div>
                    <small>私钥格式为 Ed25519 的 32 字节种子，以十六进制表示。</small>
                </v-card-text>
                <v-card-actions><v-btn @click="emit('close')">完成</v-btn></v-card-actions>
            </template>
        </v-card>
    </v-dialog>
</template>
