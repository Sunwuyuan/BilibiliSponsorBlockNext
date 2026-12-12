<script setup>
import { apiUrl } from "./api";
import { computed, nextTick, ref, shallowRef, watchEffect } from "vue";
import Portal from "./Portal.vue";
import Reports from "./Reports.vue";
import Overview from "./Overview.vue";
import Servers from "./Servers.vue";
import FederationAdmin from "./FederationAdmin.vue";
import Federation from "./Federation.vue";
import AccountMigration from "./AccountMigration.vue";

const migrationOpen = ref(false);
const verified = shallowRef(null);
const page = ref(null);
const failedUrl = ref("");
const fixedPages = {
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
    drawer = ref(false),
    message = ref(""),
    toast = ref(false);
const nav = [
    ["首页", "/"],
    ["片段浏览器", "/browser/"],
    ["排行榜", "/stats/"],
    ["社区数据", "/stats/overview/"],
    ["联邦服务器", "/servers/"],
    ["贡献者账户", "/federation/"],
    ["联邦管理", "/admin"],
    ["安装", "/install/"],
    ["支持", "/donate/"],
];
const titles = {
    servers: "联邦服务器",
    pubkey: "公钥账户",
    federation: "贡献者账户",
    federationAdmin: "联邦管理",
    home: "首页",
    index: "片段浏览器",
    video: "视频",
    uuid: "片段详情",
    username: "用户名",
    userid: "贡献者",
    ranking: "贡献排行榜",
    overview: "社区数据",
    install: "安装客户端",
    support: "支持项目",
    missing: "找不到页面",
};
watchEffect(() => {
    document.title = page.value ? `${titles[page.value.kind]} · 小电视空降助手 Next` : "小电视空降助手 Next";
});
let pending;
function notify(text) {
    message.value = text;
    toast.value = true;
}
function migrated(account) {
    verified.value = account;
    navigate("/pubkey/" + account.pair.key + "/", false, true);
}
async function navigate(href, restore = false, replace = false) {
    pending?.abort();
    const controller = new AbortController();
    pending = controller;
    const url = new URL(href, location.href);
    const samePath = location.pathname === url.pathname;
    busy.value = true;
    failedUrl.value = "";
    drawer.value = false;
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
    } catch (err) {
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
        <v-app-bar>
            <template #prepend>
                <v-app-bar-nav-icon
                    aria-label="导航菜单"
                    aria-controls="site-navigation"
                    :aria-expanded="drawer"
                    @click="drawer = !drawer"
                />
            </template>
            <v-app-bar-title>小电视空降助手 Next</v-app-bar-title>
            <v-progress-linear v-if="busy" absolute location="bottom" indeterminate color="primary" height="3" aria-label="加载页面" />
        </v-app-bar>
        <v-navigation-drawer id="site-navigation" v-model="drawer" temporary location="left" aria-label="网站导航">
            <v-list nav>
                <v-list-item v-for="[label, url] in nav" :key="url" :href="url" :title="label" :active="pathname === url" />
            </v-list>
        </v-navigation-drawer>
        <v-main
            ><v-container class="site-width content" :aria-busy="busy"
                ><v-alert v-if="failedUrl" type="error"
                    >页面数据加载失败。<v-btn @click="navigate(failedUrl, false, failedUrl === location.href)">重试</v-btn></v-alert
                ><v-fade-transition v-if="page" appear mode="out-in"
                    ><Servers v-if="page.kind === 'servers'" :key="locationKey" /><FederationAdmin
                        v-else-if="page.kind === 'federationAdmin'"
                        @notice="notify" /><Federation
                        v-else-if="['userid', 'pubkey', 'federation'].includes(page.kind)"
                        :key="locationKey"
                        :verified="verified"
                        @migrate="migrationOpen = true"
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
                            @navigate="navigate"
                            @notice="notify"
                        /> </Federation
                    ><Overview v-else-if="page.kind === 'overview'" :key="locationKey" :page="page" @navigate="navigate" /><Reports
                        v-else-if="
                            page.records ||
                            ['home', 'ranking'].includes(page.kind) ||
                            (page.kind === 'missing' && pathname.startsWith('/uuid/'))
                        "
                        :key="locationKey"
                        :p="page"
                        @navigate="navigate"
                        @notice="notify" /><Portal
                        v-else
                        :key="locationKey"
                        :p="page"
                        @navigate="navigate" /></v-fade-transition></v-container
        ></v-main>
        <v-footer class="flex-grow-0 pa-0"
            ><v-container class="site-width footer"
                ><v-divider class="mb-4" /><span>小电视空降助手 Next</span
                ><v-btn size="small" variant="text" href="https://github.com/Sunwuyuan/BilibiliSponsorBlockNext">GitHub ↗</v-btn
                ><v-btn size="small" variant="text" href="/privacy/" target="_blank" rel="noopener">隐私政策</v-btn
                ><v-btn size="small" variant="text" :href="apiUrl('/api/ready')">服务状态</v-btn></v-container
            ></v-footer
        >
        <AccountMigration v-if="migrationOpen" @close="migrationOpen = false" @verified="migrated" @notice="notify" />
        <v-snackbar v-model="toast" :timeout="2400">{{ message }}</v-snackbar>
    </v-app>
</template>
