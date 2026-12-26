<script setup>
import { computed, ref } from "vue";
import { authState, loginWithSeedHex, migrateLegacySecret, syncExtensionSession } from "./auth";
import { mdiContentCopy } from "@mdi/js";

const props = defineProps({ initialMode: { type: String, default: "" } });
const emit = defineEmits(["close", "verified", "notice"]);

const defaultMode =
    props.initialMode === "migrate"
        ? "migrate"
        : props.initialMode === "key"
          ? "login"
          : authState.extensionDetected
            ? "extension"
            : "login";

const mode = ref(defaultMode);
const seedInput = ref("");
const legacySecret = ref("");
const busy = ref(false);
const error = ref("");
const migratedKeys = ref(null);

const extKey = computed(() => authState.extensionState?.publicKey || "");

async function submitExtensionConnect() {
    if (busy.value) return;
    busy.value = true;
    error.value = "";
    try {
        const session = await syncExtensionSession(true);
        if (!session) {
            throw Error("未检测到浏览器扩展响应，请确认已安装并启用小电视空降助手扩展，且刷新当前页面。");
        }
        emit("verified", session, false);
        emit("notice", "已连接浏览器扩展并同步登录态");
        emit("close");
    } catch (e) {
        error.value = e.message;
    } finally {
        busy.value = false;
    }
}

async function submitLogin() {
    if (busy.value || !seedInput.value.trim()) return;
    busy.value = true;
    error.value = "";
    try {
        const session = await loginWithSeedHex(seedInput.value);
        seedInput.value = "";
        emit("verified", session, false);
        emit("notice", "已通过 Ed25519 私钥登录");
        emit("close");
    } catch (e) {
        error.value = e.message;
    } finally {
        busy.value = false;
    }
}

async function submitMigration() {
    if (busy.value || !legacySecret.value || migratedKeys.value) return;
    busy.value = true;
    error.value = "";
    try {
        const { session, migratedKeys: keys } = await migrateLegacySecret(legacySecret.value);
        legacySecret.value = "";
        migratedKeys.value = keys;
        emit("verified", session, true);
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
        emit("notice", "复制失败，请手动选择文本复制");
    }
}
</script>
<template>
    <v-dialog
        :model-value="true"
        :persistent="busy"
        max-width="520"
        aria-labelledby="auth-dialog-title"
        @update:model-value="
            (open) => {
                if (!open && !busy) emit('close');
            }
        "
    >
        <v-card>
            <v-card-title id="auth-dialog-title" class="pt-4 px-5 font-weight-bold">
                {{ migratedKeys ? "旧账户迁移已完成" : "登录贡献者账户" }}
            </v-card-title>

            <template v-if="!migratedKeys">
                <v-tabs v-model="mode" color="primary" class="px-5" @update:model-value="error = ''">
                    <v-tab value="extension">浏览器扩展</v-tab>
                    <v-tab value="login">私钥登录</v-tab>
                    <v-tab value="migrate">旧账户迁移</v-tab>
                </v-tabs>
                <v-divider />

                <!-- 1. Browser Extension Auto-Sync Login -->
                <div v-if="mode === 'extension'">
                    <v-card-text class="px-5 py-4">
                        <template v-if="authState.extensionDetected">
                            <p class="text-body-2 text-medium-emphasis mb-3">
                                已检测到当前浏览器中的小电视空降助手扩展。连接后网页将自动同步扩展账户登录态，所有投票与昵称修改均由扩展在本地完成请求签名，不向网页传输私钥。
                            </p>
                            <div v-if="extKey" class="mb-2">
                                <div class="text-caption text-medium-emphasis">扩展当前公钥</div>
                                <code class="mono-id">{{ extKey }}</code>
                            </div>
                        </template>
                        <template v-else>
                            <p class="text-body-2 text-medium-emphasis mb-3">
                                当前页面尚未检测到浏览器扩展桥接。请确认已安装并启用最新扩展（如刚安装或更新扩展，请先刷新本页面），也可切换至「私钥登录」。
                            </p>
                        </template>
                        <v-alert v-if="error" type="error" density="compact" class="mt-3" role="alert">{{ error }}</v-alert>
                    </v-card-text>
                    <v-divider />
                    <v-card-actions class="px-5 py-3">
                        <v-btn v-if="!authState.extensionDetected" variant="text" href="/install/" @click="emit('close')">安装扩展</v-btn>
                        <v-spacer />
                        <v-btn variant="text" :disabled="busy" @click="emit('close')">取消</v-btn>
                        <v-btn color="primary" variant="flat" :loading="busy" @click="submitExtensionConnect">
                            {{ authState.extensionDetected ? "连接扩展并同步" : "重试检测扩展" }}
                        </v-btn>
                    </v-card-actions>
                </div>

                <!-- 2. Private Key Login -->
                <form v-else-if="mode === 'login'" @submit.prevent="submitLogin">
                    <v-card-text class="px-5 py-4">
                        <p class="text-body-2 text-medium-emphasis mb-4">
                            输入扩展导出的 64 位十六进制 Ed25519 私钥。网页仅在本次会话中保留私钥，用于本地签名。登录后可在「我的」中将账户写入扩展。
                        </p>
                        <v-text-field
                            v-model="seedInput"
                            label="Ed25519 私钥（64 位十六进制）"
                            type="password"
                            autocomplete="off"
                            autofocus
                            :readonly="busy"
                        />
                        <v-alert v-if="error" type="error" density="compact" class="mt-3" role="alert">{{ error }}</v-alert>
                    </v-card-text>
                    <v-divider />
                    <v-card-actions class="px-5 py-3">
                        <v-spacer />
                        <v-btn variant="text" :disabled="busy" @click="emit('close')">取消</v-btn>
                        <v-btn type="submit" color="primary" variant="flat" :disabled="!seedInput.trim() || busy" :loading="busy">
                            登录
                        </v-btn>
                    </v-card-actions>
                </form>

                <!-- 3. Legacy Private ID Migration -->
                <form v-else @submit.prevent="submitMigration">
                    <v-card-text class="px-5 py-4">
                        <p class="text-body-2 text-medium-emphasis mb-4">
                            将旧版私有用户 ID 派生为联邦 Ed25519 密钥对并在当前节点登记绑定。仅在受信任节点执行此操作。
                        </p>
                        <v-text-field
                            v-model="legacySecret"
                            label="旧版私有用户 ID"
                            type="password"
                            autocomplete="off"
                            autofocus
                            :readonly="busy"
                        />
                        <v-alert v-if="error" type="error" density="compact" class="mt-3" role="alert">{{ error }}</v-alert>
                    </v-card-text>
                    <v-divider />
                    <v-card-actions class="px-5 py-3">
                        <v-spacer />
                        <v-btn variant="text" :disabled="busy" @click="emit('close')">取消</v-btn>
                        <v-btn type="submit" color="primary" variant="flat" :disabled="!legacySecret || busy" :loading="busy">
                            派生并迁移
                        </v-btn>
                    </v-card-actions>
                </form>
            </template>

            <template v-else>
                <v-card-text class="px-5 py-4">
                    <p class="text-body-2 mb-4">已生成并绑定 Ed25519 密钥对，请复制并备份以下私钥。</p>
                    <div
                        v-for="([label, value], idx) in [
                            ['Ed25519 公钥', migratedKeys.key],
                            ['Ed25519 私钥（32 字节十六进制种子）', migratedKeys.seedHex],
                        ]"
                        :key="label"
                    >
                        <v-divider v-if="idx > 0" class="my-3" />
                        <div class="d-flex align-center justify-space-between mb-1">
                            <span class="text-caption text-medium-emphasis">{{ label }}</span>
                            <v-btn size="x-small" variant="text" :prepend-icon="mdiContentCopy" @click="copy(value, label)">复制</v-btn>
                        </div>
                        <code class="mono-id">{{ value }}</code>
                    </div>
                </v-card-text>
                <v-divider />
                <v-card-actions class="px-5 py-3">
                    <v-spacer />
                    <v-btn color="primary" variant="flat" @click="emit('close')">完成</v-btn>
                </v-card-actions>
            </template>
        </v-card>
    </v-dialog>
</template>
