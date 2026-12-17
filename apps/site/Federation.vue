<script setup>
import { apiOrigin, apiUrl } from "./api";
import { computed, ref, onMounted, onBeforeUnmount } from "vue";
import AccountActions from "./AccountActions.vue";
import RecordLink from "./RecordLink.vue";
import FederationRecord from "./FederationRecord.vue";
import ServerLink from "./ServerLink.vue";
import { mdiMagnify } from "@mdi/js";

const props = defineProps({ verified: Object, account: String, username: String, publicKey: String, categories: Object });
const emit = defineEmits(["navigate", "notice", "login", "migrate", "logout"]);
const localOrigin = apiOrigin;
const initialQueryUser = new URLSearchParams(location.search).get("user")?.trim() || "";
const base = "/api/federation",
    id = ref(props.publicKey || props.account || initialQueryUser),
    view = ref(null),
    error = ref(""),
    busy = ref(false);
const contributor = ref(null);
const reportProfile = ref({});

const usedServers = computed(() =>
    [
        ...new Set([...(view.value?.activityOrigins || view.value?.contributionOrigins || []), ...(reportProfile.value.origins || [])]),
    ].sort(),
);
const profileUsername = computed(
    () => props.username || contributor.value?.username || view.value?.username || reportProfile.value.name || "",
);
const displayName = computed(() => profileUsername.value || contributor.value?.userid || props.account || props.publicKey);
const bindingKeys = computed(() => [...new Set(view.value?.bindings.map((b) => b.key) || [])]);
const categoryLabels = computed(() => props.categories || contributor.value?.categories);
const isProfilePage = computed(() => Boolean(props.account || props.publicKey || initialQueryUser));
const isOwnProfile = computed(() => {
    if (!props.verified || !isProfilePage.value) return false;
    const myKey = props.verified.pair?.key;
    if (myKey && (props.publicKey === myKey || initialQueryUser === myKey || bindingKeys.value.includes(myKey))) {
        return true;
    }
    const myUsers = new Set([props.verified.user, props.verified.nativeUser].filter(Boolean));
    if (!myUsers.size) return false;
    return [
        props.account,
        initialQueryUser,
        contributor.value?.userid,
        view.value?.id,
        view.value?.nativeAccount,
        ...(view.value?.bindings?.map((b) => b.user) || []),
    ].some((u) => u && myUsers.has(u));
});
const showAccountActions = computed(() => Boolean(props.verified && (!isProfilePage.value || isOwnProfile.value)));

let active = true;
onBeforeUnmount(() => {
    active = false;
});
async function api(path, body, headers = {}) {
    const r = await fetch(apiUrl(path), {
        method: body === undefined ? "GET" : "POST",
        redirect: "error",
        cache: "no-store",
        headers: { "Content-Type": "application/json", ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!r.ok) {
        throw Error(r.status === 403 ? "当前操作未获本节点授权" : `请求失败（HTTP ${r.status}）`);
    }
    return r.json();
}
async function run(fn) {
    busy.value = true;
    error.value = "";
    try {
        await fn();
    } catch (e) {
        error.value = e.message;
    } finally {
        busy.value = false;
    }
}
async function lookup(more = false, replace = false) {
    const user = more ? view.value.id : id.value.trim();
    if (!/^(?:[0-9a-f]{64}|PORT)$/.test(user)) throw Error("请输入有效的 64 位十六进制公开用户 ID 或 Ed25519 公钥。");
    const result = await api(base + "/users/" + user + (more ? "?before=" + view.value.next : ""));
    if (more) {
        view.value.history.push(...result.history);
        view.value.next = result.next;
        return;
    }
    if (!active) return;
    const binding = result.bindings.find((b) => b.origin === localOrigin) || result.bindings[0];
    const key = binding?.key || (user === props.publicKey ? user : null);
    const canonical = key ? "/pubkey/" + key + "/" : "/userid/" + user + "/";
    if (canonical !== location.pathname) {
        const alias = replace || user === props.account || user === props.publicKey;
        const params = new URLSearchParams(alias ? location.search : "");
        params.delete("user");
        emit("navigate", canonical + (params.size ? "?" + params : "") + (alias ? location.hash : ""), false, alias);
        return;
    }
    view.value = result;
    if (props.publicKey) {
        const accountId = binding?.user || result.nativeAccount;
        if (accountId) contributor.value = await api("/api/site/userid/" + accountId + "/" + location.search);
    }
}
function refreshAccount() {
    emit("navigate", location.pathname + location.search, false, true);
}
onMounted(() => {
    if (!id.value) return;
    run(() => lookup(false, true));
});
</script>
<template>
    <div>
        <div class="page-header">
            <div>
                <h1>{{ account || publicKey ? displayName : "贡献者账户" }}</h1>
                <p v-if="!account && !publicKey" class="page-subtitle">
                    按公开用户 ID 或 Ed25519 公钥查询贡献记录；使用本地私钥登录可修改公开用户名。
                </p>
            </div>
            <div v-if="!verified" class="d-flex align-center flex-wrap ga-2">
                <v-btn color="primary" variant="flat" size="small" @click="emit('login')">登录账户</v-btn>
                <v-btn variant="outlined" size="small" @click="emit('migrate')">旧账户迁移</v-btn>
            </div>
        </div>

        <AccountActions
            v-if="showAccountActions"
            :verified="verified"
            :current-name="isOwnProfile ? profileUsername : ''"
            @notice="emit('notice', $event)"
            @saved="refreshAccount"
            @logout="emit('logout')"
        />

        <v-alert v-if="error" type="error" class="mb-4" role="alert">{{ error }}</v-alert>

        <!-- Account Lookup Card -->
        <v-card class="pa-4 mb-6">
            <v-form class="d-flex align-start flex-wrap ga-3" @submit.prevent="run(() => lookup())">
                <v-text-field
                    v-model="id"
                    label="64 位公开用户 ID 或 Ed25519 公钥"
                    clearable
                    class="flex-grow-1"
                    style="min-width: 260px"
                />
                <v-btn type="submit" color="primary" height="48" class="px-6" :loading="busy" :prepend-icon="mdiMagnify">查询</v-btn>
            </v-form>
        </v-card>

        <!-- Profile Summary Card -->
        <v-card v-if="account || publicKey" class="pa-5 mb-6">
            <dl class="kv-grid">
                <div v-if="publicKey || bindingKeys.length" class="kv-item">
                    <dt>Ed25519 公钥</dt>
                    <dd class="d-flex flex-column ga-1">
                        <RecordLink
                            v-for="key in bindingKeys.length ? bindingKeys : [publicKey]"
                            :key="key"
                            :value="key"
                            :label="key"
                            :href="'/pubkey/' + key + '/'"
                            @notice="emit('notice', $event)"
                        />
                    </dd>
                </div>
                <div v-if="contributor?.userid || account" class="kv-item">
                    <dt>公开用户 ID</dt>
                    <dd>
                        <RecordLink
                            :value="contributor?.userid || account"
                            :label="contributor?.userid || account"
                            @notice="emit('notice', $event)"
                        />
                    </dd>
                </div>
                <div class="kv-item">
                    <dt>收录节点</dt>
                    <dd>
                        <div v-if="usedServers.length" class="d-flex flex-wrap ga-x-3 ga-y-1">
                            <ServerLink v-for="origin in usedServers" :key="origin" :origin="origin" />
                        </div>
                        <span v-else class="text-medium-emphasis text-body-2">
                            {{ view ? "暂无节点记录" : "—" }}
                        </span>
                    </dd>
                </div>
            </dl>
        </v-card>

        <!-- Contributor Segment Statistics & Browser Table -->
        <slot :contributor="contributor" :update-profile="(profile) => (reportProfile = profile)" />

        <!-- Federation Signed Event Log Card -->
        <v-card v-if="view" class="mt-6">
            <v-card-item>
                <v-card-title class="text-subtitle-1 font-weight-bold">签名变更日志</v-card-title>
            </v-card-item>
            <v-divider />
            <div v-if="view.history.length" class="table-scroll">
                <v-table hover density="comfortable">
                    <thead>
                        <tr>
                            <th style="width: 175px">时间</th>
                            <th>变更内容</th>
                            <th style="width: 210px">节点 / 序号</th>
                            <th style="width: 96px">状态</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="e in view.history" :key="e.cursor">
                            <td class="cell-nowrap text-medium-emphasis">{{ new Date(e.body.at).toLocaleString("zh-CN") }}</td>
                            <td>
                                <FederationRecord
                                    :record="e.body"
                                    :changed="e.changed"
                                    :categories="categoryLabels"
                                    @notice="emit('notice', $event)"
                                />
                            </td>
                            <td class="cell-nowrap">
                                <ServerLink :origin="e.body.origin" />
                                <span class="text-medium-emphasis"> · #{{ e.body.seq }}</span>
                            </td>
                            <td class="cell-nowrap">
                                <v-chip v-if="!e.allowed" size="x-small" color="error">已受限</v-chip>
                                <span v-else class="text-caption" :class="e.current ? 'text-high-emphasis' : 'text-medium-emphasis'">
                                    {{ e.current ? "当前生效" : "历史版本" }}
                                </span>
                            </td>
                        </tr>
                    </tbody>
                </v-table>
            </div>
            <div v-else class="pa-6 text-center text-medium-emphasis text-body-2">暂无签名变更记录。</div>

            <template v-if="view.next">
                <v-divider />
                <div class="pa-3 d-flex justify-center">
                    <v-btn variant="tonal" size="small" :loading="busy" @click="run(() => lookup(true))">加载更早记录</v-btn>
                </div>
            </template>
        </v-card>
    </div>
</template>
