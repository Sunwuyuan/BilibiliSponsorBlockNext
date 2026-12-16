<script setup>
import { computed, onMounted, ref } from "vue";
import { mdiArrowRight, mdiDatabaseOutline, mdiDownload, mdiFileDocumentOutline, mdiGithub, mdiOpenInNew } from "@mdi/js";

const { p } = defineProps({ p: Object });
const emit = defineEmits(["navigate"]);
const repo = "https://github.com/Sunwuyuan/BilibiliSponsorBlockNext";
const chromeStore = "https://chromewebstore.google.com/detail/kafcjihdjkahachlchkgnmpiompjnoid";
const firefoxStore = "https://addons.mozilla.org/zh-CN/firefox/addon/bsbn/";
const isFirefox = typeof navigator !== "undefined" && /Firefox\//i.test(navigator.userAgent);
const release = repo + "/releases/latest/download/";

const metrics = [
    ["贡献用户", "contributorCount"],
    ["有效片段", "totalSubmissions"],
    ["累计跳过", "skipCount"],
    ["节省时间（分钟）", "minutesSaved"],
];
const fmt = (n) => (n == null ? "—" : Number(n).toLocaleString("zh-CN", { maximumFractionDigits: 0 }));
const installers = {
    chrome: ["Chrome", "chrome://extensions", "加载已解压的扩展程序", "chrome.zip"],
    edge: ["Edge", "edge://extensions", "加载解压缩的扩展", "chrome.zip"],
    firefox: ["Firefox", "about:debugging#/runtime/this-firefox", "临时载入附加组件", "firefox.zip"],
};
const tab = ref("chrome");
function syncTab() {
    const key = location.hash.slice(1);
    if (Object.hasOwn(installers, key)) tab.value = key;
}
onMounted(syncTab);
const active = computed(() => installers[tab.value]);
function choose(key) {
    tab.value = key;
    history.replaceState(null, "", "#" + key);
}
</script>
<template>
    <div>
        <!-- Home Page -->
        <template v-if="p.kind === 'home'">
            <section class="hero">
                <h1 class="headline">捍卫生命时间的权利</h1>
                <p class="lede">由社区贡献的云端数据库</p>
                <div class="d-flex flex-wrap align-center ga-3">
                    <v-btn
                        color="primary"
                        size="large"
                        :href="isFirefox ? firefoxStore : chromeStore"
                        target="_blank"
                        rel="noopener"
                        :append-icon="mdiArrowRight"
                    >
                        {{ isFirefox ? "从 Firefox 附加组件安装" : "从 Chrome 应用商店安装" }}
                    </v-btn>
                    <v-btn
                        variant="tonal"
                        size="large"
                        :href="isFirefox ? chromeStore : firefoxStore"
                        target="_blank"
                        rel="noopener"
                        :append-icon="mdiOpenInNew"
                    >
                        {{ isFirefox ? "Chrome 应用商店" : "Firefox 附加组件" }}
                    </v-btn>
                    <v-btn variant="outlined" size="large" href="/browser/">浏览片段</v-btn>
                    <v-btn variant="text" size="large" href="/install/#downloads" :prepend-icon="mdiDownload"> 离线扩展包 </v-btn>
                </div>
            </section>

            <section class="mb-8">
                <div class="metrics-strip">
                    <div v-for="[label, key] in metrics" :key="key">
                        <div class="metric-label">{{ label }}</div>
                        <div class="stat-value">{{ fmt(p.summary?.[key]) }}</div>
                    </div>
                </div>
                <div class="mt-2">
                    <v-btn variant="text" size="small" color="primary" href="/stats/overview/" :append-icon="mdiArrowRight">
                        查看每日统计趋势
                    </v-btn>
                </div>
            </section>
        </template>

        <!-- Leaderboard (Home top 5 or full /stats/) -->
        <template v-if="['home', 'ranking'].includes(p.kind)">
            <div class="page-header">
                <div>
                    <component :is="p.kind === 'home' ? 'h2' : 'h1'">贡献排行榜</component>
                    <p v-if="p.kind === 'ranking'" class="page-subtitle">按提交片段数量排序，展示前 100 位贡献者。</p>
                </div>
                <v-btn v-if="p.kind === 'home'" variant="text" size="small" color="primary" href="/stats/" :append-icon="mdiArrowRight">
                    全部排名
                </v-btn>
            </div>

            <v-card class="mb-6">
                <div class="table-scroll">
                    <v-table hover density="comfortable">
                        <thead>
                            <tr>
                                <th style="width: 72px">排名</th>
                                <th>贡献者</th>
                                <th class="text-end">提交片段</th>
                                <th class="text-end">节省分钟</th>
                                <th class="text-end">跳过次数</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="([name, count, minutes, views, id], i) in p.leaders" :key="i">
                                <td class="text-medium-emphasis tabular-nums">{{ i + (p.start || 1) }}</td>
                                <td class="name-cell" :title="name">
                                    <a v-if="id" :href="'/userid/' + encodeURIComponent(id) + '/'" class="font-weight-medium">{{ name }}</a>
                                    <template v-else>{{ name }}</template>
                                </td>
                                <td class="text-end cell-nowrap">{{ fmt(count) }}</td>
                                <td class="text-end cell-nowrap">{{ fmt(minutes) }}</td>
                                <td class="text-end cell-nowrap">{{ fmt(views) }}</td>
                            </tr>
                            <tr v-if="!p.leaders?.length">
                                <td colspan="5" class="text-center text-medium-emphasis py-6">暂无排行榜数据</td>
                            </tr>
                        </tbody>
                    </v-table>
                </div>

                <template v-if="p.pages > 1">
                    <v-divider />
                    <div class="pa-3 d-flex justify-center">
                        <v-pagination
                            :length="p.pages"
                            :model-value="p.number"
                            @update:model-value="(n) => emit('navigate', '?page=' + n)"
                        />
                    </div>
                </template>
            </v-card>
        </template>

        <!-- Install Page -->
        <template v-if="p.kind === 'install'">
            <div class="page-header">
                <div>
                    <h1>安装浏览器扩展</h1>
                    <p class="page-subtitle">安装完成后刷新哔哩哔哩视频页面即可生效。</p>
                </div>
            </div>

            <v-row dense class="mb-6">
                <v-col cols="12" md="6">
                    <v-card class="pa-5 h-100 d-flex flex-column justify-space-between ga-4">
                        <div>
                            <h2 class="mb-1">Chrome 应用商店</h2>
                            <p class="text-body-2 text-medium-emphasis ma-0">
                                适用于 Chrome、Edge、Brave 等 Chromium 内核浏览器，支持自动接收更新。
                            </p>
                        </div>
                        <div>
                            <v-btn color="primary" :href="chromeStore" target="_blank" rel="noopener" :append-icon="mdiOpenInNew">
                                前往 Chrome 商店安装
                            </v-btn>
                        </div>
                    </v-card>
                </v-col>
                <v-col cols="12" md="6">
                    <v-card class="pa-5 h-100 d-flex flex-column justify-space-between ga-4">
                        <div>
                            <h2 class="mb-1">Firefox 附加组件</h2>
                            <p class="text-body-2 text-medium-emphasis ma-0">
                                适用于 Mozilla Firefox 浏览器，已通过官方签名审核并支持自动接收更新。
                            </p>
                        </div>
                        <div>
                            <v-btn color="primary" :href="firefoxStore" target="_blank" rel="noopener" :append-icon="mdiOpenInNew">
                                前往 Firefox 商店安装
                            </v-btn>
                        </div>
                    </v-card>
                </v-col>
            </v-row>

            <v-card id="downloads">
                <v-card-item>
                    <v-card-title class="text-subtitle-1 font-weight-bold">离线扩展包手动安装</v-card-title>
                </v-card-item>
                <v-tabs :model-value="tab" color="primary" class="px-4" @update:model-value="choose">
                    <v-tab v-for="(item, key) in installers" :key="key" :value="key">{{ item[0] }}</v-tab>
                </v-tabs>
                <v-divider />
                <v-fade-transition mode="out-in">
                    <div :key="tab" class="pa-5">
                        <v-btn class="mb-5" color="primary" variant="tonal" :href="release + active[3]" :prepend-icon="mdiDownload">
                            下载 {{ active[0] }} 扩展包（{{ active[3] }}）
                        </v-btn>
                        <v-timeline side="end" density="compact" align="start" truncate-line="both" dot-color="primary" size="x-small">
                            <v-timeline-item>将压缩包解压至本地固定目录（安装后请勿移动或删除该目录）。</v-timeline-item>
                            <v-timeline-item>
                                在浏览器地址栏访问 <code class="mono-id">{{ active[1] }}</code>。{{
                                    tab === "firefox" ? "" : "开启右上角「开发者模式」。"
                                }}
                            </v-timeline-item>
                            <v-timeline-item>
                                点击「{{ active[2] }}」，{{
                                    tab === "firefox"
                                        ? "选择解压目录内的 manifest.json 文件（临时附加组件在重启浏览器后需重新载入）。"
                                        : "选择包含 manifest.json 的解压文件夹。"
                                }}
                            </v-timeline-item>
                        </v-timeline>
                    </div>
                </v-fade-transition>
            </v-card>
        </template>

        <!-- Support & About Page -->
        <template v-if="p.kind === 'support'">
            <div class="page-header">
                <h1>关于与参与项目</h1>
            </div>

            <v-row dense class="mb-6">
                <v-col cols="12" md="6">
                    <v-card class="pa-5 h-100 d-flex flex-column justify-space-between">
                        <div>
                            <h2 class="mb-2">代码仓库与问题反馈</h2>
                            <p class="text-body-2 text-medium-emphasis mb-4">
                                可在视频播放器内提交标注与投票，或在 GitHub 提交问题反馈与代码补丁。
                            </p>
                        </div>
                        <div>
                            <v-btn
                                color="primary"
                                :href="repo"
                                target="_blank"
                                rel="noopener"
                                :prepend-icon="mdiGithub"
                                :append-icon="mdiOpenInNew"
                            >
                                访问 GitHub 仓库
                            </v-btn>
                        </div>
                    </v-card>
                </v-col>
                <v-col cols="12" md="6">
                    <v-card class="h-100">
                        <v-card-item>
                            <v-card-title class="text-subtitle-1 font-weight-bold">数据归档与许可协议</v-card-title>
                        </v-card-item>
                        <v-divider />
                        <v-list density="compact">
                            <v-list-item
                                title="公开数据库快照"
                                subtitle="GitHub Releases 归档快照"
                                :prepend-icon="mdiDatabaseOutline"
                                :append-icon="mdiOpenInNew"
                                :href="repo + '/releases/tag/snapshot-2026-12-04'"
                                target="_blank"
                                rel="noopener"
                            />
                            <v-list-item
                                title="CC BY-NC-SA 4.0 许可协议"
                                subtitle="Creative Commons Attribution-NonCommercial-ShareAlike 4.0"
                                :prepend-icon="mdiFileDocumentOutline"
                                :append-icon="mdiOpenInNew"
                                href="https://creativecommons.org/licenses/by-nc-sa/4.0/"
                                target="_blank"
                                rel="noopener"
                            />
                        </v-list>
                    </v-card>
                </v-col>
            </v-row>
        </template>

        <!-- Upstream Attribution Footer (Home & Support) -->
        <div v-if="['home', 'support'].includes(p.kind)" class="pt-4 text-caption text-medium-emphasis">
            <v-divider class="mb-4" />
            <div class="d-flex align-center justify-space-between flex-wrap ga-2">
                <span>基于 BilibiliSponsorBlock、SponsorBlock、BSBbrowser 与 SBbrowser 构建。</span>
                <div class="d-flex flex-wrap ga-4">
                    <a href="https://github.com/hanydd/BilibiliSponsorBlock" target="_blank" rel="noopener">BilibiliSponsorBlock ↗</a>
                    <a href="https://sponsor.ajay.app/" target="_blank" rel="noopener">SponsorBlock ↗</a>
                    <a :href="repo + '/releases/tag/snapshot-2026-12-04'" target="_blank" rel="noopener">数据库快照 ↗</a>
                </div>
            </div>
        </div>

        <!-- 404 Missing Page -->
        <v-card v-if="p.kind === 'missing'" class="py-8 px-4">
            <v-empty-state headline="404" title="未找到对应页面或记录" text="请核对视频 BV / av 号、用户公开 ID、公钥或片段 UUID。">
                <template #actions>
                    <v-btn color="primary" href="/browser/">前往片段浏览器</v-btn>
                </template>
            </v-empty-state>
        </v-card>
    </div>
</template>
