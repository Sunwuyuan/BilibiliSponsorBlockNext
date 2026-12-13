<script setup>
import { computed, onMounted, onBeforeUnmount, ref, watch } from "vue";
import Browser from "./Browser.vue";
import Portal from "./Portal.vue";
import ServerLink from "./ServerLink.vue";
import { apiUrl } from "./api";
const props = defineProps({ p: Object, reportPath: String });
const emit = defineEmits(["navigate", "notice", "profile"]);
const local = ref(null),
    peers = ref([]),
    directoryError = ref(false);
const controller = new AbortController();
const localRanking = ref(null);
const rankedPage = ["home", "ranking"].includes(props.p.kind);
const sources = computed(() =>
    [{ url: local.value, report: props.p, ranking: localRanking.value }, ...peers.value.filter((n) => n.report)].filter(
        (n) => n.report.kind !== "missing",
    ),
);
const accountName = computed(() => sources.value.map((n) => n.report.username).find(Boolean));
const unavailable = computed(() => peers.value.filter((p) => !p.key || p.error));
watch(
    sources,
    () => {
        if (props.p.kind === "userid")
            emit("profile", {
                name: accountName.value,
                origins: sources.value.filter((n) => n.url && n.report.user_submissions > 0).map((n) => n.url),
            });
    },
    { immediate: true },
);
// Each reporting endpoint paginates its own records. A smaller source must not
// repeat its last page when another source still has results.
const combined = computed(() => {
    const all = sources.value;
    const base = all[0]?.report || props.p;
    const params = new URLSearchParams(location.search);
    const requested = Number(params.get("page") || 1);
    if (rankedPage) {
        if (!localRanking.value && !peers.value.some((n) => n.ranking)) return base;
        const totals = new Map(),
            summary = {};
        for (const n of all) {
            for (const [field, value] of Object.entries(n.report.summary || {}))
                if (typeof value === "number") summary[field] = (summary[field] || 0) + value;
            for (const [index, [name, count, minutes, views, id]] of (n.ranking || n.report.leaders || []).entries()) {
                // Older peers publish names without IDs. Equal display names do not establish identity.
                const identity = id || (/^(?:[a-f0-9]{64}|PORT)$/.test(name) ? name : null);
                const key = identity || `${n.url}/${index}`;
                const row = totals.get(key) || [name, 0, 0, 0, identity];
                if (row[0] === identity && name !== identity) row[0] = name;
                row[1] += count;
                row[2] += minutes;
                row[3] += views;
                totals.set(key, row);
            }
        }
        const ranked = [...totals.values()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]))).slice(0, 100);
        const home = base.kind === "home",
            pages = home ? 1 : Math.max(1, Math.ceil(ranked.length / 25)),
            number = Math.min(pages, Math.max(1, Number.isInteger(requested) ? requested : 1));
        const offset = (number - 1) * 25;
        return { ...base, summary, leaders: ranked.slice(offset, offset + (home ? 5 : 25)), pages, number, start: offset + 1 };
    }
    const pages = Math.max(1, ...all.map((n) => n.report.pages || 1));
    const number = !Number.isInteger(requested) ? 1 : requested < 1 || requested > pages ? pages : requested;
    const visible = all.filter((n) => (n.report.number || 1) === number);
    const records = base.records && visible.flatMap((n) => (n.report.records || []).map((row) => ({ ...row, origin: n.url })));
    if (records && all.length > 1) {
        const sort = params.get("sort") || "-timesubmitted",
            key = sort.replace(/^-/, "");
        if (base.columns.includes(key)) {
            const collator = new Intl.Collator("zh-CN", { numeric: true });
            records.sort((a, b) => (sort.startsWith("-") ? -1 : 1) * collator.compare(a[key] ?? "", b[key] ?? ""));
        }
    }
    const result = { ...base, pages, number, records, username: accountName.value };
    for (const field of ["submissions", "ignored", "hidden", "user_submissions", "user_ignored", "user_hidden", "views", "ignored_views"]) {
        if (field in base) result[field] = all.reduce((sum, n) => sum + Number(n.report[field] || 0), 0);
    }
    const percent = (part, total) => (total ? Math.round((part / total) * 1000) / 10 : 0);
    result.percent_ignored = percent(result.user_ignored, result.user_submissions);
    result.percent_ignored_views = percent(result.ignored_views, result.views);
    result.vip = all.some((n) => n.report.vip);
    result.warnings = [...new Set(all.flatMap((n) => n.report.warnings || []))];
    result.locks = all.flatMap((n) => n.report.locks || []);
    if (base.account_search) {
        const matches = all.map((n) => n.report.account_search).filter(Boolean);
        const pages = Math.max(...matches.map((m) => m.pages));
        const number = Math.min(Number(params.get("matches")) || 1, pages);
        result.account_search = {
            ...base.account_search,
            pages,
            number,
            ids: [...new Set(matches.filter((m) => m.number === number).flatMap((m) => m.ids))],
        };
    }
    result.binding_pages = Math.max(1, ...all.map((n) => n.report.binding_pages || 1));
    result.binding_page = Math.min(Number(params.get("bindings")) || 1, result.binding_pages);
    result.youtube_bindings = all
        .filter((n) => n.report.binding_page === result.binding_page)
        .flatMap((n) => (n.report.youtube_bindings || []).map((b) => ({ ...b, origin: n.url })));
    return result;
});
async function readReport(url, path) {
    const endpoint = url ? "/api/federation/report?" + new URLSearchParams({ server: url, path }) : "/api/site" + path;
    return fetch(apiUrl(endpoint), { signal: controller.signal });
}
async function readRanking(url) {
    const leaders = [];
    for (let page = 1; ; page++) {
        const response = await readReport(url, "/stats/?accounts=1&page=" + page);
        if (!response.ok) throw Error();
        const report = await response.json();
        if (report.kind !== "ranking" || report.number !== page) throw Error();
        leaders.push(...report.leaders);
        if (page >= report.pages) return leaders;
    }
}
async function load(peer) {
    peer.loading = true;
    peer.error = false;
    try {
        const path = props.reportPath || location.pathname + location.search;
        const response = await fetch(apiUrl("/api/federation/report?" + new URLSearchParams({ server: peer.url, path })), {
            signal: controller.signal,
        });
        if (response.status === 404) {
            peer.missing = true;
            return;
        }
        if (!response.ok) throw Error();
        const result = await response.json();
        if (!["index", "video", "uuid", "userid", "home", "ranking"].includes(result.kind)) throw Error();
        peer.report = result;
        if (rankedPage) peer.ranking = await readRanking(peer.url);
    } catch {
        peer.error = true;
    } finally {
        peer.loading = false;
    }
}
onMounted(async () => {
    try {
        const response = await fetch(apiUrl("/api/federation/servers"), { signal: controller.signal });
        if (response.status === 404) return;
        if (!response.ok) throw Error();
        const nodes = await response.json();
        local.value = nodes.find((n) => n.local)?.url;
        peers.value = nodes.filter((n) => !n.local);
        await Promise.all([
            ...peers.value.filter((n) => n.key).map(load),
            ...(rankedPage ? [readRanking(null).then((rows) => (localRanking.value = rows))] : []),
        ]);
    } catch {
        directoryError.value = true;
    }
});
onBeforeUnmount(() => controller.abort());
</script>
<template>
    <div>
        <Browser
            v-if="combined.records"
            :p="combined"
            :origin="local"
            @navigate="emit('navigate', $event)"
            @notice="emit('notice', $event)"
        />
        <Portal v-else :p="combined" @navigate="emit('navigate', $event)" />
        <v-alert v-if="directoryError" type="warning">联邦服务器目录读取失败</v-alert>
        <v-progress-linear v-if="peers.some((p) => p.loading)" indeterminate aria-label="正在汇总服务器数据" />
        <v-expansion-panels v-if="unavailable.length" flat class="mt-4"
            ><v-expansion-panel :title="`${unavailable.length} 个节点的数据暂不可用`"
                ><v-expansion-panel-text
                    ><v-list
                        ><v-list-item v-for="peer in unavailable" :key="peer.url">
                            <ServerLink :origin="peer.url" /> {{ peer.key ? "读取失败" : "等待验签" }}
                            <v-btn v-if="peer.key" @click="load(peer)">重试</v-btn>
                        </v-list-item></v-list
                    ></v-expansion-panel-text
                ></v-expansion-panel
            ></v-expansion-panels
        >
    </div>
</template>
