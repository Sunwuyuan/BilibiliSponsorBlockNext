<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { mdiSkipNext, mdiReplay, mdiArrowRight, mdiDownload } from '@mdi/js'
const { p } = defineProps({ p: Object })
const repo = 'https://github.com/Sunwuyuan/BilibiliSponsorBlockNext'
const release = repo + '/releases/download/client-v0.18.0.1/'
const metrics = [
    ['贡献用户', 'contributorCount'],
    ['有效片段', 'totalSubmissions'],
    ['累计跳过', 'skipCount'],
    ['节省时间（分钟）', 'minutesSaved'],
]
const fmt = (n) => (n == null ? '—' : Number(n).toLocaleString('zh-CN', { maximumFractionDigits: 0 }))
const skipped = ref(false),
    seeking = ref(false)
let timer
function skip() {
    if (skipped.value) {
        skipped.value = false
        return
    }
    seeking.value = true
    timer = setTimeout(() => {
        skipped.value = true
        seeking.value = false
    }, 420)
}
onUnmounted(() => clearTimeout(timer))
const installers = {
    chrome: ['Chrome', 'chrome://extensions', '加载已解压的扩展程序', 'chrome.zip'],
    edge: ['Edge', 'edge://extensions', '加载解压缩的扩展', 'chrome.zip'],
    firefox: ['Firefox', 'about:debugging#/runtime/this-firefox', '临时载入附加组件', 'firefox.zip'],
}
const tab = ref('chrome')
function syncTab() {
    const key = location.hash.slice(1)
    if (Object.hasOwn(installers, key)) tab.value = key
}
onMounted(syncTab)
const active = computed(() => installers[tab.value])
function choose(key) {
    tab.value = key
    history.replaceState(null, '', '#' + key)
}
</script>
<template>
    <v-sheet color="transparent">
        <template v-if="p.kind === 'home'">
            <v-row align="center" class="hero"
                ><v-col cols="12" md="6"
                    ><h1 class="headline">跳过恰饭，<br />接着看。</h1>
                    <p class="lede">社区一起标记 B 站视频中的赞助、片头和互动提醒。空降助手在播放时自动跳过。</p>
                    <v-btn color="primary" size="large" href="/install/" :append-icon="mdiDownload">安装扩展</v-btn
                    ><v-btn size="large" variant="text" href="/browser/" :append-icon="mdiArrowRight">浏览片段</v-btn></v-col
                >
                <v-col cols="12" md="6"
                    ><v-sheet class="demo" rounded="sm" color="#173F34"
                        ><small>片段跳过演示</small>
                        <div class="clock" aria-live="polite">{{ skipped ? '00:42' : '00:18' }}<small> / 01:00</small></div>
                        <v-progress-linear
                            :model-value="skipped ? 70 : 30"
                            :indeterminate="seeking"
                            color="#BDEDAA"
                            bg-color="#C8D8CC"
                            height="6"
                            aria-label="演示播放进度"
                        />
                        <div class="demo-controls">
                            <span>赞助片段 · 24 秒</span
                            ><v-btn
                                variant="outlined"
                                :prepend-icon="skipped ? mdiReplay : mdiSkipNext"
                                :disabled="seeking"
                                @click="skip"
                                >{{ skipped ? '重播' : '跳过' }}</v-btn
                            >
                        </div></v-sheet
                    ></v-col
                ></v-row
            >
            <v-divider /><v-row class="metrics"
                ><v-col v-for="[label, key] in metrics" :key="key" cols="6" md="3"
                    ><span>{{ label }}</span
                    ><strong>{{ fmt(p.summary[key]) }}</strong></v-col
                ></v-row
            ><v-btn variant="text" href="/stats/overview/" :append-icon="mdiArrowRight">查看社区数据</v-btn>
        </template>
        <template v-if="['home', 'ranking'].includes(p.kind)"
            ><div class="section-head">
                <component :is="p.kind === 'home' ? 'h2' : 'h1'">贡献排行榜</component
                ><v-btn v-if="p.kind === 'home'" variant="text" href="/stats/" :append-icon="mdiArrowRight">全部排名</v-btn>
            </div>
            <p v-if="p.kind === 'ranking'" class="lede">按提交片段数排序，展示前 100 位贡献者。</p>
            <v-table
                ><thead>
                    <tr>
                        <th>排名</th>
                        <th>贡献者</th>
                        <th>提交片段</th>
                        <th>节省分钟</th>
                        <th>跳过次数</th>
                    </tr>
                </thead>
                <tbody>
                    <tr v-for="([name, count, minutes, views], i) in p.leaders" :key="i">
                        <td>{{ i + 1 }}</td>
                        <td class="name" :title="name">{{ name }}</td>
                        <td>{{ fmt(count) }}</td>
                        <td>{{ fmt(minutes) }}</td>
                        <td>{{ fmt(views) }}</td>
                    </tr>
                </tbody></v-table
            ></template
        >
        <template v-if="p.kind === 'overview'"
            ><h1>社区数据</h1>
            <p class="lede">
                已覆盖 {{ fmt(p.summary.coveredVideos) }} 个视频。过去 30 天，共有 {{ fmt(p.summary.mau30) }} 位用户贡献标注。
            </p>
            <h2>近 30 天的标注</h2>
            <v-table
                ><thead>
                    <tr>
                        <th>日期（北京时间）</th>
                        <th>贡献人数</th>
                        <th>提交片段</th>
                        <th>新增视频</th>
                    </tr>
                </thead>
                <tbody>
                    <tr v-for="d in p.days" :key="d.date">
                        <td>{{ d.date }}</td>
                        <td>{{ fmt(d.dau) }}</td>
                        <td>{{ fmt(d.dailySubmissions) }}</td>
                        <td>{{ fmt(d.dailyCoveredVideos) }}</td>
                    </tr>
                </tbody></v-table
            ></template
        >
        <template v-if="p.kind === 'install'"
            ><h1>安装空降助手</h1>
            <p class="lede">选择浏览器，下载对应的扩展包。安装后刷新 B 站视频页即可使用。</p>
            <v-tabs :model-value="tab" color="primary" @update:model-value="choose"
                ><v-tab v-for="(item, key) in installers" :key="key" :value="key">{{ item[0] }}</v-tab></v-tabs
            ><v-divider /><v-fade-transition mode="out-in"
                ><v-sheet :key="tab" class="py-8"
                    ><h2>{{ active[0] }} 安装步骤</h2>
                    <ol class="steps">
                        <li>下载并解压扩展包。</li>
                        <li>
                            在地址栏打开 <code>{{ active[1] }}</code
                            >。{{ tab === 'firefox' ? '' : '启用开发者模式。' }}
                        </li>
                        <li>
                            选择「{{ active[2] }}」，{{
                                tab === 'firefox'
                                    ? '打开解压目录中的 manifest.json。此包未签名，重启后需重新载入。'
                                    : '加载含 manifest.json 的解压目录。'
                            }}
                        </li>
                    </ol>
                    <v-btn color="primary" :href="release + active[3]" :prepend-icon="mdiDownload"
                        >下载 {{ active[0] }} 扩展包</v-btn
                    ></v-sheet
                ></v-fade-transition
            ></template
        >
        <template v-if="p.kind === 'support'"
            ><h1>支持项目</h1>
            <p class="lede">在 B 站播放器标注片段、给已有标注投票，或在 GitHub 反馈问题、提交代码。</p>
            <v-btn color="primary" :href="repo">前往项目仓库 ↗</v-btn></template
        >
        <template v-if="p.kind === 'support'"
            ><h2 class="mt-12">浏览器与数据来源</h2>
            <p>片段浏览器沿用 BSBbrowser 与 SBbrowser 的工作。原项目公开标注数据采用 CC BY-NC-SA 4.0 许可。</p>
            <v-btn variant="text" href="https://github.com/hanydd/BSBbrowser">BSBbrowser ↗</v-btn
            ><v-btn variant="text" href="https://github.com/Lartza/SBbrowser">SBbrowser ↗</v-btn
            ><v-btn variant="text" href="https://creativecommons.org/licenses/by-nc-sa/4.0/">数据许可 ↗</v-btn></template
        >
        <template v-if="['home', 'support'].includes(p.kind)"
            ><h2 class="mt-12">开源与致谢</h2>
            <p>感谢小电视空降助手、SponsorBlock 和贡献标注的社区用户。</p>
            <v-btn variant="text" href="https://github.com/hanydd/BilibiliSponsorBlock">小电视空降助手 ↗</v-btn
            ><v-btn variant="text" href="https://sponsor.ajay.app/">SponsorBlock ↗</v-btn
            ><v-btn variant="text" :href="repo + '/releases/tag/snapshot-2026-12-04'">公开数据库快照 ↗</v-btn></template
        >
        <template v-if="p.kind === 'missing'"
            ><h1>找不到页面</h1>
            <p class="lede">请核对视频链接、用户标识或片段 UUID。</p>
            <v-btn color="primary" href="/browser/">返回片段浏览器</v-btn></template
        >
    </v-sheet>
</template>
