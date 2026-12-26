<script setup>
import { apiUrl } from "./api";
import { authState, initExtensionAuth, logoutAuthSession } from "./auth";
import { computed, nextTick, onMounted, ref, watchEffect } from "vue";
import MyAccount from "./MyAccount.vue";
import Portal from "./Portal.vue";
import Reports from "./Reports.vue";
import Overview from "./Overview.vue";
import Servers from "./Servers.vue";
import FederationAdmin from "./FederationAdmin.vue";
import Federation from "./Federation.vue";
import AccountMigration from "./AccountMigration.vue";
import { useDisplay, useTheme } from "vuetify";
import {
    mdiHomeOutline,
    mdiMovieSearchOutline,
    mdiPodium,
    mdiChartBar,
    mdiServerNetwork,
    mdiAccountOutline,
    mdiDownloadOutline,
    mdiInformationOutline,
    mdiWeatherNight,
    mdiWhiteBalanceSunny,
    mdiThemeLightDark,
    mdiAccountCircleOutline,
    mdiChevronDown,
} from "@mdi/js";

const authDialogMode = ref("");
const verified = computed(() => authState.verified);
const page = ref(null);
const failedUrl = ref("");
const fixedPages = {
    "/me/": "me",
    "/me": "me",
    "/servers/": "servers",
    "/install/": "install",
    "/donate/": "support",
    "/federation/": "federation",
    "/admin": "federationAdmin",
    "/admin/": "federationAdmin",
    "/federation/admin/": "federationAdmin",
};
const locationKey = ref(location.href);
const pathname = computed(() => new URL(locationKey.value).pathname);
const search = computed(() => new URL(locationKey.value).search);
const busy = ref(false),
    drawer = ref(null),
    message = ref(""),
    toast = ref(false);

const navGroups = [
    {
        heading: "数据与检索",
        items: [
            ["首页", "/", mdiHomeOutline, ["home"]],
            ["片段浏览器", "/browser/", mdiMovieSearchOutline, ["index", "video", "uuid", "username"]],
            ["贡献排行榜", "/stats/", mdiPodium, ["ranking"]],
            ["社区统计", "/stats/overview/", mdiChartBar, ["overview"]],
        ],
    },
    {
        heading: "网络与身份",
        items: [
            ["我的", "/me/", mdiAccountCircleOutline, ["me"]],
            ["联邦服务器", "/servers/", mdiServerNetwork, ["servers"]],
            ["贡献者账户", "/federation/", mdiAccountOutline, ["federation", "userid", "pubkey"]],
        ],
    },
    {
        heading: "客户端与项目",
        items: [
            ["安装扩展", "/install/", mdiDownloadOutline, ["install"]],
            ["关于与支持", "/donate/", mdiInformationOutline, ["support"]],
        ],
    },
];

const { mdAndUp } = useDisplay();
const theme = useTheme();
const themeChoice = ref("system");

function cycleTheme() {
    const order = ["system", "light", "dark"];
    const next = order[(order.indexOf(themeChoice.value) + 1) % order.length];
    themeChoice.value = next;
    if (typeof theme.change === "function") {
        theme.change(next);
    } else {
        theme.global.name.value = next === "system" ? (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light") : next;
    }
}

const themeIcon = computed(() =>
    themeChoice.value === "light" ? mdiWhiteBalanceSunny : themeChoice.value === "dark" ? mdiWeatherNight : mdiThemeLightDark,
);
const themeLabel = computed(() =>
    themeChoice.value === "light" ? "浅色主题" : themeChoice.value === "dark" ? "深色主题" : "跟随系统主题",
);

const titles = {
    me: "我的",
    servers: "联邦服务器",
    pubkey: "公钥账户",
    federation: "贡献者账户",
    federationAdmin: "节点管理",
    home: "捍卫生命时间的权利",
    index: "片段浏览器",
    video: "视频标注详情",
    uuid: "片段详情",
    username: "账户检索",
    userid: "贡献者档案",
    ranking: "贡献排行榜",
    overview: "社区统计",
    install: "安装浏览器扩展",
    support: "关于与支持",
    missing: "未找到页面",
};

watchEffect(() => {
    if (page.value) {
        document.title = page.value.kind === "home" ? "捍卫生命时间的权利" : `${titles[page.value.kind]} · 小电视空降助手 Next`;
    }
});

let pending;
function notify(text) {
    message.value = text;
    toast.value = true;
}
function onAuthenticated(account, redirectProfile = false) {
    if (page.value?.kind === "me") return;
    if (redirectProfile || ["federation"].includes(page.value?.kind)) {
        navigate("/pubkey/" + account.pair.key + "/", false, true);
    }
}
function logoutAccount() {
    const wasExtension = authState.verified?.source === "extension";
    logoutAuthSession();
    notify(wasExtension ? "已断开扩展登录同步" : "已退出当前会话");
}
onMounted(() => {
    initExtensionAuth();
});
async function navigate(href, restore = false, replace = false) {
    pending?.abort();
    const controller = new AbortController();
    pending = controller;
    const url = new URL(href, location.href);
    const samePath = location.pathname === url.pathname;
    busy.value = true;
    failedUrl.value = "";
    if (!mdAndUp.value) drawer.value = false;
    try {
        const key = url.pathname.match(/^\/pubkey\/([a-f0-9]{64})\/$/);
        let data,
            dest = new URL(url);
        if (fixedPages[url.pathname]) data = { kind: fixedPages[url.pathname] };
        else if (key) data = { kind: "pubkey", publicKey: key[1] };
        else {
            const response = await fetch(apiUrl("/api/site" + url.pathname + url.search), { signal: controller.signal });
            if (!response.ok && response.status !== 404) throw Error();
            data = await response.json();
            const resolved = new URL(response.url);
            dest.pathname = resolved.pathname.slice("/api/site".length);
            dest.search = resolved.search;
        }
        if (controller.signal.aborted) return;
        dest.hash = url.hash;
        if (replace || (restore && dest.href !== location.href)) history.replaceState(null, "", dest);
        else if (!restore) history.pushState(null, "", dest);
        page.value = data;
        locationKey.value = dest.href;
        await nextTick();
        if (dest.hash) document.getElementById(dest.hash.slice(1))?.scrollIntoView();
        else if (!samePath) window.scrollTo(0, 0);
    } catch {
        if (!controller.signal.aborted) failedUrl.value = url.href;
    } finally {
        if (controller === pending) busy.value = false;
    }
}
function follow(event) {
    const a = event.target.closest("a[href]");
    if (
        !a ||
        event.defaultPrevented ||
        event.button ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.altKey ||
        a.target ||
        a.origin !== location.origin ||
        /^\/(api\/|stats\/api\/|privacy\/|assets\/|static\/)/.test(a.pathname)
    )
        return;
    event.preventDefault();
    navigate(a.href);
}
window.addEventListener("popstate", () => navigate(location.href, true));
navigate(location.href, true);
</script>
<template>
    <v-app @click="follow">
        <v-app-bar flat border="b" density="comfortable" color="surface">
            <template #prepend>
                <v-app-bar-nav-icon
                    aria-label="导航菜单"
                    aria-controls="site-navigation"
                    :aria-expanded="drawer"
                    @click="drawer = !drawer"
                />
            </template>
            <v-app-bar-title>
                <a class="brand" href="/">
                    <img src="./logo.png" alt="" width="28" height="28" />
                    <span>小电视空降助手 Next</span>
                </a>
            </v-app-bar-title>
            <template #append>
                <div class="d-flex align-center ga-2 pe-2">
                    <v-menu v-if="verified" location="bottom end">
                        <template #activator="{ props: menuProps }">
                            <v-btn
                                v-bind="menuProps"
                                variant="tonal"
                                color="primary"
                                size="small"
                                :prepend-icon="mdiAccountCircleOutline"
                                :append-icon="mdiChevronDown"
                            >
                                <span class="text-truncate" style="max-width: 150px">
                                    {{ verified.username || verified.pair.key.slice(0, 8) + "…" }}
                                </span>
                            </v-btn>
                        </template>
                        <v-card min-width="260" max-width="320">
                            <div class="pa-3">
                                <div class="text-caption text-medium-emphasis">
                                    {{ verified.source === "extension" ? "浏览器扩展已同步" : "本地私钥登录" }}
                                </div>
                                <div v-if="verified.username" class="text-body-2 font-weight-bold">{{ verified.username }}</div>
                                <div class="text-caption mono-id text-medium-emphasis">{{ verified.pair.key.slice(0, 20) }}…</div>
                            </div>
                            <v-divider />
                            <v-list density="compact">
                                <v-list-item title="我的" href="/me/" @click.prevent="navigate('/me/')" />
                                <v-list-item title="公开贡献档案" :href="'/pubkey/' + verified.pair.key + '/'" @click.prevent="navigate('/pubkey/' + verified.pair.key + '/')" />
                                <v-list-item title="切换登录方式" @click="authDialogMode = 'open'" />
                                <v-list-item
                                    :title="verified.source === 'extension' ? '断开扩展同步' : '退出登录'"
                                    @click="logoutAccount"
                                />
                            </v-list>
                        </v-card>
                    </v-menu>
                    <v-btn v-else color="primary" variant="flat" size="small" @click="authDialogMode = 'open'">登录</v-btn>

                    <v-btn
                        v-if="!authState.extensionDetected && page?.kind !== 'install'"
                        variant="outlined"
                        size="small"
                        href="/install/"
                        class="d-none d-sm-inline-flex"
                    >
                        安装扩展
                    </v-btn>
                    <v-btn variant="text" size="small" :icon="themeIcon" :title="themeLabel" :aria-label="themeLabel" @click="cycleTheme" />
                </div>
            </template>
            <v-progress-linear v-if="busy" absolute location="bottom" indeterminate color="primary" height="2" aria-label="正在加载数据" />
        </v-app-bar>

        <v-navigation-drawer id="site-navigation" v-model="drawer" mobile-breakpoint="md" width="236" location="left" aria-label="网站导航">
            <v-list nav density="comfortable" class="pa-3" color="primary">
                <template v-for="(group, gi) in navGroups" :key="group.heading">
                    <v-divider v-if="gi > 0" class="my-2" />
                    <v-list-subheader class="text-caption font-weight-bold">{{ group.heading }}</v-list-subheader>
                    <v-list-item
                        v-for="[label, url, icon, kinds] in group.items"
                        :key="url"
                        :href="url"
                        :title="label"
                        :prepend-icon="icon"
                        :active="kinds.includes(page?.kind)"
                        :aria-current="kinds.includes(page?.kind) ? 'page' : undefined"
                        rounded="md"
                    />
                </template>
            </v-list>
            <template #append>
                <v-divider />
                <div class="drawer-info text-caption">
                    <div class="font-weight-medium mb-1">系统与项目</div>
                    <div class="d-flex flex-wrap ga-x-3 ga-y-1">
                        <a href="https://github.com/Sunwuyuan/BilibiliSponsorBlockNext" target="_blank" rel="noopener">GitHub ↗</a>
                        <a href="/privacy/" target="_blank" rel="noopener">隐私政策</a>
                        <a :href="apiUrl('/api/ready')" target="_blank" rel="noopener">服务状态</a>
                        <a href="/admin" :aria-current="page?.kind === 'federationAdmin' ? 'page' : undefined">节点管理</a>
                    </div>
                    <div class="mt-2">
                        创建者 <a href="https://github.com/hanydd" target="_blank" rel="noopener">hanyd</a> 和
                        <a href="https://wuyuan.dev" target="_blank" rel="noopener">Sunwuyuan</a>
                    </div>
                </div>
            </template>
        </v-navigation-drawer>

        <v-main>
            <v-container class="site-width content" :aria-busy="busy">
                <v-alert v-if="failedUrl" type="error" class="mb-4">
                    <div class="d-flex align-center justify-space-between flex-wrap ga-3">
                        <span>请求页面数据失败，请检查网络连接或稍后重试。</span>
                        <v-btn size="small" variant="tonal" @click="navigate(failedUrl, false, failedUrl === location.href)">重试</v-btn>
                    </div>
                </v-alert>

                <v-fade-transition v-if="page" appear mode="out-in">
                    <Servers v-if="page.kind === 'servers'" :key="locationKey" />
                    <MyAccount v-else-if="page.kind === 'me'" :key="verified?.pair.key || 'guest'" @login="authDialogMode = 'open'" @logout="logoutAccount" @notice="notify" />
                    <FederationAdmin v-else-if="page.kind === 'federationAdmin'" @notice="notify" />
                    <Federation
                        v-else-if="['userid', 'pubkey', 'federation'].includes(page.kind)"
                        :key="locationKey"
                        :verified="verified"
                        @login="authDialogMode = 'open'"
                        @migrate="authDialogMode = 'migrate'"
                        @logout="logoutAccount"
                        v-slot="{ contributor, updateProfile }"
                        :public-key="page.publicKey"
                        :account="page.userid"
                        :username="page.username"
                        :categories="page.categories"
                        @navigate="navigate"
                        @notice="notify"
                    >
                        <Reports
                            v-if="page.kind === 'userid' || contributor"
                            :p="contributor || page"
                            :report-path="'/userid/' + (contributor?.userid || page.userid) + '/' + search"
                            @profile="updateProfile"
                            @login="authDialogMode = 'open'"
                            @navigate="navigate"
                            @notice="notify"
                        />
                    </Federation>
                    <Overview v-else-if="page.kind === 'overview'" :key="locationKey" :page="page" @navigate="navigate" />
                    <Reports
                        v-else-if="
                            page.records ||
                            ['home', 'ranking'].includes(page.kind) ||
                            (page.kind === 'missing' && pathname.startsWith('/uuid/'))
                        "
                        :key="locationKey"
                        :p="page"
                        @login="authDialogMode = 'open'"
                        @navigate="navigate"
                        @notice="notify"
                    />
                    <Portal v-else :key="locationKey" :p="page" @navigate="navigate" />
                </v-fade-transition>
            </v-container>
        </v-main>

        <AccountMigration
            v-if="authDialogMode"
            :initial-mode="authDialogMode"
            @close="authDialogMode = ''"
            @verified="onAuthenticated"
            @notice="notify"
        />
        <v-snackbar v-model="toast" :timeout="2400">{{ message }}</v-snackbar>
    </v-app>
</template>
