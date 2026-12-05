<script setup>
import { computed, nextTick, ref, watchEffect } from 'vue'
import { useTheme } from 'vuetify'
import { mdiThemeLightDark, mdiMenu } from '@mdi/js'
import Portal from './Portal.vue'
import Browser from './Browser.vue'

const page = ref(JSON.parse(document.getElementById('site-data').textContent))
const locationKey = ref(location.href)
const pathname = computed(() => new URL(locationKey.value).pathname)
const busy = ref(false),
    drawer = ref(false),
    message = ref(''),
    toast = ref(false)
const theme = useTheme()
const nav = [
    ['首页', '/'],
    ['片段浏览器', '/browser/'],
    ['排行榜', '/stats/'],
    ['社区数据', '/stats/overview/'],
    ['安装', '/install/'],
    ['支持', '/donate/'],
]
const titles = {
    home: '首页',
    index: '片段浏览器',
    video: '视频',
    uuid: '片段详情',
    username: '用户名',
    userid: '贡献者',
    ranking: '贡献排行榜',
    overview: '社区数据',
    install: '安装客户端',
    support: '支持项目',
    missing: '找不到页面',
}
watchEffect(() => {
    document.title = `${titles[page.value.kind]} · 小电视空降助手 Next`
})
let pending
function notify(text) {
    message.value = text
    toast.value = true
}
function toggleTheme() {
    const name = theme.global.current.value.dark ? 'paper' : 'night'
    theme.change(name)
    localStorage.setItem('site-theme', name)
}
async function navigate(href, restore = false) {
    pending?.abort()
    const controller = new AbortController()
    pending = controller
    const url = new URL(href, location.href)
    const samePath = location.pathname === url.pathname
    busy.value = true
    drawer.value = false
    try {
        const response = await fetch(url, { headers: { 'X-Site-View': '1' }, signal: controller.signal })
        if (!response.ok && response.status !== 404) throw Error()
        const data = await response.json()
        if (controller.signal.aborted) return
        const dest = new URL(response.url)
        dest.hash = url.hash
        if (!restore) history.pushState(null, '', dest)
        page.value = data
        locationKey.value = dest.href
        await nextTick()
        if (dest.hash) document.getElementById(dest.hash.slice(1))?.scrollIntoView()
        else if (!samePath) window.scrollTo(0, 0)
    } catch (err) {
        if (!controller.signal.aborted) location.assign(url)
    } finally {
        if (controller === pending) busy.value = false
    }
}
function follow(event) {
    const a = event.target.closest('a[href]')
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
        a.pathname.startsWith('/api/')
    )
        return
    event.preventDefault()
    navigate(a.href)
}
window.addEventListener('popstate', () => navigate(location.href, true))
</script>
<template>
    <v-app @click="follow">
        <v-app-bar flat border="b" density="comfortable"
            ><v-container class="site-width d-flex align-center py-0 ga-2">
                <v-btn class="brand px-0" variant="text" href="/">小电视空降助手 <small>Next</small></v-btn
                ><v-spacer />
                <v-btn
                    v-for="[label, url] in nav"
                    :key="url"
                    :href="url"
                    class="d-none d-md-flex"
                    variant="text"
                    :active="pathname === url"
                    >{{ label }}</v-btn
                >
                <v-btn :icon="mdiThemeLightDark" aria-label="切换明暗主题" @click="toggleTheme" /><v-btn
                    :icon="mdiMenu"
                    class="d-md-none"
                    aria-label="导航菜单"
                    @click="drawer = !drawer"
                /> </v-container
            ><v-progress-linear v-if="busy" absolute location="bottom" indeterminate color="primary" height="3" aria-label="加载页面"
        /></v-app-bar>
        <v-navigation-drawer v-model="drawer" temporary location="right"
            ><v-list><v-list-item v-for="[label, url] in nav" :key="url" :href="url" :title="label" /></v-list
        ></v-navigation-drawer>
        <v-main
            ><v-container class="site-width content" :aria-busy="busy"
                ><v-fade-transition appear mode="out-in"
                    ><Browser v-if="page.records" :key="locationKey" :p="page" @navigate="navigate" @notice="notify" /><Portal
                        v-else
                        :key="locationKey"
                        :p="page" /></v-fade-transition></v-container
        ></v-main>
        <v-footer class="flex-grow-0 pa-0"
            ><v-container class="site-width footer"
                ><v-divider class="mb-4" /><span>小电视空降助手 Next</span
                ><v-btn size="small" variant="text" href="https://github.com/Sunwuyuan/BilibiliSponsorBlockNext">GitHub ↗</v-btn
                ><v-btn size="small" variant="text" href="/api/ready">服务状态</v-btn></v-container
            ></v-footer
        >
        <v-snackbar v-model="toast" :timeout="2400">{{ message }}</v-snackbar>
    </v-app>
</template>
