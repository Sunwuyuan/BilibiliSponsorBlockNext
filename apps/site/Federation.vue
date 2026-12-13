<script setup>
import { apiOrigin, apiUrl } from "./api";
import { computed, ref, onMounted, onBeforeUnmount } from "vue";
import AccountActions from "./AccountActions.vue";
import RecordLink from "./RecordLink.vue";
import FederationRecord from "./FederationRecord.vue";
import ServerLink from "./ServerLink.vue";
const props = defineProps({ verified: Object, account: String, username: String, publicKey: String, categories: Object });
const emit = defineEmits(["navigate", "notice", "migrate"]);
const accountActions = ref(null),
    localOrigin = apiOrigin;
const base = "/api/federation",
    id = ref(props.publicKey || props.account || new URLSearchParams(location.search).get("user") || ""),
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
const displayName = computed(
    () =>
        props.username ||
        contributor.value?.username ||
        view.value?.username ||
        reportProfile.value.name ||
        contributor.value?.userid ||
        props.account ||
        props.publicKey,
);
const bindingKeys = computed(() => [...new Set(view.value?.bindings.map((b) => b.key) || [])]);
const categoryLabels = computed(() => props.categories || contributor.value?.categories);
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
        throw Error(r.status === 403 ? "此操作未获本站授权" : `请求失败（HTTP ${r.status}）`);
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
    if (!/^(?:[0-9a-f]{64}|PORT)$/.test(user)) throw Error("请输入 64 位公开 ID 或公钥");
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
        <h1 v-if="!account && !publicKey" class="text-h4 mb-5">贡献者账户</h1>
        <v-alert v-if="error" type="error" class="mb-4" role="alert">{{ error }}</v-alert>
        <v-form class="account-search" @submit.prevent="run(() => lookup())"
            ><v-text-field v-model="id" label="公开用户 ID 或 Ed25519 公钥" />
            <div class="d-flex align-center ga-2 mb-3">
                <v-btn type="submit" color="primary" :loading="busy">查询账户</v-btn
                ><v-btn type="button" variant="text" aria-haspopup="dialog" @click="emit('migrate')">账户迁移</v-btn>
            </div></v-form
        >
        <h1 v-if="account || publicKey" class="profile-name">{{ displayName }}</h1>
        <AccountActions
            v-if="verified && view"
            ref="accountActions"
            :verified="verified"
            :category-actions="view.categoryActions"
            :categories="categoryLabels"
            @notice="emit('notice', $event)"
            @saved="refreshAccount"
        />
        <slot :contributor="contributor" :update-profile="(profile) => (reportProfile = profile)" />
        <template v-if="view">
            <h2 class="mt-5">已验证的关联</h2>
            <v-list v-if="view.bindings.length"
                ><v-list-item v-for="key in bindingKeys" :key="key">
                    <RecordLink :value="key" :label="key" :href="'/pubkey/' + key + '/'" @notice="emit('notice', $event)" /> </v-list-item
            ></v-list>
            <p v-else>该账户尚无本站采信的公钥关联。</p>
            <h2 class="mt-5">账户活动</h2>
            <v-table v-if="view.history.length"
                ><thead>
                    <tr>
                        <th>节点记录时间</th>
                        <th>记录</th>
                        <th>来源 / 序号</th>
                        <th>状态</th>
                    </tr>
                </thead>
                <tbody>
                    <tr v-for="e in view.history" :key="e.cursor">
                        <td>{{ new Date(e.body.at).toLocaleString() }}</td>
                        <td>
                            <FederationRecord
                                :record="e.body"
                                :changed="e.changed"
                                :categories="categoryLabels"
                                :can-vote="!!verified && e.current && e.allowed && e.body.origin === localOrigin"
                                @vote="accountActions.voteOn($event)"
                                @notice="emit('notice', $event)"
                            />
                        </td>
                        <td><ServerLink :origin="e.body.origin" /> · {{ e.body.seq }}</td>
                        <td>{{ !e.allowed ? "受限" : e.current ? "当前公开" : "历史记录" }}</td>
                    </tr>
                </tbody></v-table
            >
            <p v-else>暂无账户活动。</p>
            <v-btn v-if="view.next" :disabled="busy" @click="run(() => lookup(true))">更早记录</v-btn>
        </template>
        <v-expansion-panels v-if="account || contributor" flat class="mt-4"
            ><v-expansion-panel title="账户标识与服务器"
                ><v-expansion-panel-text
                    ><dl class="profile-details">
                        <div>
                            <dt>原公开 ID</dt>
                            <dd>
                                <RecordLink
                                    :value="contributor?.userid || account"
                                    :label="contributor?.userid || account"
                                    @notice="emit('notice', $event)"
                                />
                            </dd>
                        </div>
                        <div>
                            <dt>使用过的服务器</dt>
                            <dd>
                                <ul v-if="usedServers.length">
                                    <li v-for="origin in usedServers" :key="origin">
                                        <ServerLink :origin="origin" />
                                    </li>
                                </ul>
                                <span v-else>{{ view ? "暂无已收录的贡献服务器" : "尚未取得服务器记录" }}</span>
                            </dd>
                        </div>
                    </dl></v-expansion-panel-text
                ></v-expansion-panel
            ></v-expansion-panels
        >
    </div>
</template>
<style scoped>
.profile-name {
    margin: clamp(24px, 4vw, 48px) 0;
    font-size: clamp(1.5rem, 3vw, 2.35rem);
    font-weight: 700;
    line-height: 1.12;
    overflow-wrap: anywhere;
}
.profile-details {
    font-size: 0.94rem;
}
.profile-details > div {
    display: grid;
    grid-template-columns: 9em minmax(0, 1fr);
    gap: 12px;
    align-items: baseline;
    padding-block: 6px;
}
.profile-details dt {
    color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity));
}
.profile-details dd {
    margin: 0;
    overflow-wrap: anywhere;
}
.profile-details ul {
    list-style: none;
    padding: 0;
    line-height: 1.8;
}
@media (max-width: 600px) {
    .profile-details > div {
        grid-template-columns: 1fr;
        gap: 3px;
    }
}
</style>
