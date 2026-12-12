/** 固定 GitHub 来源，避免请求参数被用于访问其他仓库或任意 URL。 */
const GITHUB_API = "https://api.github.com/repos/hanydd/BilibiliSponsorBlock";
const MAX_BYTES = 256 * 1024;
const MAX_FILE_BYTES = 64 * 1024;
const MAX_FILES = 32;
const MAX_CONCURRENT_DOWNLOADS = 4;
const DOWNLOAD_TIMEOUT = 12_000;
const REFRESH_INTERVAL = 60 * 60 * 1000;
const RETRY_INTERVAL = 15 * 60 * 1000;

interface TreeEntry {
    path: string;
    type: string;
    mode: string;
    sha: string;
    size?: number;
}
interface OtaConfig {
    schemaVersion: 1;
    configs: Record<string, { schemaVersion: number; data: Record<string, unknown> }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasSafeKeys(value: unknown, depth = 0): boolean {
    if (depth > 32) return false;
    if (value === null || typeof value !== "object") return true;
    return Object.entries(value).every(
        ([key, item]) => !["__proto__", "prototype", "constructor"].includes(key) && hasSafeKeys(item, depth + 1),
    );
}

async function githubJson(path: string, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted();
    const response = await fetch(GITHUB_API + path, {
        headers: { Accept: "application/vnd.github+json", "User-Agent": "BilibiliSponsorBlock-OTA" },
        redirect: "error",
        signal,
    });
    if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`GitHub returned ${response.status}`);
    }
    if (Number(response.headers.get("content-length")) > MAX_BYTES) {
        await response.body?.cancel();
        throw new Error("GitHub response too large");
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Empty GitHub response");
    let bytes = 0;
    let text = "";
    const decoder = new TextDecoder("utf-8", { fatal: true });
    try {
        for (;;) {
            const { done, value } = await reader.read();
            signal.throwIfAborted();
            if (done) return JSON.parse(text + decoder.decode()) as unknown;
            bytes += value.byteLength;
            if (bytes > MAX_BYTES) throw new Error("GitHub response too large");
            text += decoder.decode(value, { stream: true });
        }
    } finally {
        await reader.cancel();
    }
}

async function getTree(ref: string, signal: AbortSignal): Promise<TreeEntry[]> {
    const value = await githubJson(`/git/trees/${ref}`, signal);
    if (!isRecord(value) || value.truncated !== false || !Array.isArray(value.tree)) throw new Error("Invalid GitHub tree");
    for (const entry of value.tree) {
        if (
            !isRecord(entry) ||
            typeof entry.path !== "string" ||
            typeof entry.mode !== "string" ||
            typeof entry.type !== "string" ||
            typeof entry.sha !== "string" ||
            !/^[a-f0-9]{40}$/.test(entry.sha)
        ) {
            throw new Error("Invalid GitHub tree entry");
        }
    }
    return value.tree as TreeEntry[];
}

export async function downloadOtaConfig(): Promise<string> {
    const controller = new AbortController();
    // 整轮共用预算，给客户端的 15 秒超时留出响应时间。
    const timeout = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT);
    try {
        const root = await getTree("master", controller.signal);
        const directory = root.find((entry) => entry.path === "ota");
        if (!directory || directory.type !== "tree" || directory.mode !== "040000") throw new Error("Missing OTA directory");
        // 根目录解析后按对象 SHA 读取子目录和文件，保证一次下载使用同一目录快照。
        const files = (await getTree(directory.sha, controller.signal)).filter((entry) => entry.path.endsWith(".json"));
        if (!files.length || files.length > MAX_FILES) throw new Error("Invalid OTA file count");
        for (const file of files) {
            if (
                !/^[a-z][a-zA-Z0-9]{0,63}\.json$/.test(file.path) ||
                file.type !== "blob" ||
                ["constructor.json", "prototype.json"].includes(file.path) ||
                !["100644", "100755"].includes(file.mode) ||
                !Number.isInteger(file.size) ||
                file.size < 1 ||
                file.size > MAX_FILE_BYTES
            )
                throw new Error("Invalid OTA file");
        }

        const config: OtaConfig = { schemaVersion: 1, configs: {} };
        for (let index = 0; index < files.length; index += MAX_CONCURRENT_DOWNLOADS) {
            const batch = files.slice(index, index + MAX_CONCURRENT_DOWNLOADS);
            const values = await Promise.all(
                batch.map(async (file) => {
                    const blob = await githubJson(`/git/blobs/${file.sha}`, controller.signal);
                    if (!isRecord(blob) || blob.encoding !== "base64" || typeof blob.content !== "string")
                        throw new Error("Invalid GitHub blob");
                    const bytes = Buffer.from(blob.content, "base64");
                    if (bytes.byteLength !== file.size || bytes.byteLength > MAX_FILE_BYTES) throw new Error("Invalid OTA file size");
                    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
                    // 文件位于响应的 configs.<name> 下，深度从完整响应根开始计算。
                    if (
                        !isRecord(value) ||
                        !Number.isInteger(value.schemaVersion) ||
                        Number(value.schemaVersion) < 1 ||
                        !isRecord(value.data) ||
                        !hasSafeKeys(value, 2)
                    )
                        throw new Error("Invalid OTA config file");
                    return { schemaVersion: Number(value.schemaVersion), data: value.data };
                }),
            );
            batch.forEach((file, offset) => {
                config.configs[file.path.slice(0, -5)] = values[offset];
            });
        }
        const body = JSON.stringify(config);
        if (Buffer.byteLength(body) > MAX_BYTES) throw new Error("OTA config too large");
        return body;
    } finally {
        clearTimeout(timeout);
        // 任一文件失败时停止其他下载，不能发布部分配置。
        controller.abort();
    }
}

/** 下载并校验全部文件后才替换缓存；失败时保留已有配置，并延迟下一次刷新。 */
export class OtaCache {
    private body: string | null = null;
    private nextRefresh = 0;
    private refreshing: Promise<void> | null = null;

    constructor(
        private readonly download = downloadOtaConfig,
        private readonly now = Date.now,
    ) {}

    async get(): Promise<string | null> {
        if (this.now() >= this.nextRefresh && this.refreshing === null) {
            this.refreshing = this.download()
                .then((body) => {
                    this.body = body;
                    this.nextRefresh = this.now() + REFRESH_INTERVAL;
                })
                .catch((error: unknown) => {
                    this.nextRefresh = this.now() + RETRY_INTERVAL;
                    // eslint-disable-next-line no-console
                    console.warn("[OTA] Config refresh failed", error);
                })
                .finally(() => {
                    this.refreshing = null;
                });
        }
        // 已有缓存时不等待 GitHub；首次加载需等待，避免返回尚未完整校验的配置。
        if (!this.body && this.refreshing !== null) await this.refreshing;
        return this.body;
    }
}
