import axios from "axios";
import { createHash, createPrivateKey, createPublicKey, KeyObject, sign, verify } from "crypto";
import { statfs } from "fs/promises";
import os from "os";
import { config } from "../config";
import { db, privateDB } from "../databases/databases";
import { Logger } from "../utils/logger";
import { promiseOrTimeout } from "../utils/promise";
import { getServiceRole } from "../utils/serviceMode";
import redis from "./redis/redis";
import { MIRROR_HEARTBEAT_KEY } from "./mirrorHeartbeat";
import { calculateEgressMbps, MAX_QPS_WINDOW_SECONDS, MIN_QPS_WINDOW_SECONDS, NginxQpsSample, NginxQpsSampler } from "./nginxVts";

export const MIRROR_REPORT_PROTOCOL_VERSION = 1;
const SIGNATURE_PREFIX = "BSB-MIRROR-V1";

export interface MirrorReport {
    version: 1;
    reportedAt: number;
    role: "primary" | "mirror" | "community-mirror";
    commit: string;
    uptimeSeconds: number;
    traffic?: NginxQpsSample | null;
    dependencies: {
        api: boolean;
        postgres: boolean;
        redis: boolean | null;
    };
    data: {
        heartbeatUpdatedAt: number | null;
        heartbeatAgeSeconds: number | null;
        stale: boolean | null;
        postgresSyncLagSeconds: number | null;
    };
    resources: {
        cpuUsedPercent: number | null;
        memoryUsedPercent: number | null;
        diskUsedPercent: number | null;
    };
    capacity: {
        egressLimitMbps: number | null;
    };
}

interface MirrorRegistration {
    mirrorId: string;
    url: string;
    publicKey: string;
}

interface StoredMirrorReport {
    acceptedAt: number;
    report: MirrorReport;
}

interface CpuSnapshot {
    idle: number;
    total: number;
}

let previousCpuSnapshot = readCpuSnapshot();
let lastSequence = 0;
let reporterTimer: NodeJS.Timeout | null = null;
const nginxQpsSampler = new NginxQpsSampler();
let reportInFlight: Promise<void> | null = null;

export function mirrorReportKey(mirrorId: string): string {
    return `mirror:report:${mirrorId}`;
}

export function mirrorSequenceKey(mirrorId: string): string {
    return `mirror:sequence:${mirrorId}`;
}

function mirrorRateKey(mirrorId: string, timestamp: number): string {
    return `mirror:rate:${mirrorId}:${Math.floor(timestamp / 60000)}`;
}

export function mirrorSignatureInput(mirrorId: string, timestamp: string, sequence: string, rawBody: Buffer): Buffer {
    const digest = createHash("sha256").update(rawBody).digest("hex");
    return Buffer.from(`${SIGNATURE_PREFIX}\n${mirrorId}\n${timestamp}\n${sequence}\n${digest}`, "utf8");
}

export function signMirrorReport(mirrorId: string, timestamp: string, sequence: string, rawBody: Buffer, privateKey: KeyObject): string {
    return sign(null, mirrorSignatureInput(mirrorId, timestamp, sequence, rawBody), privateKey).toString("base64");
}

export function verifyMirrorReportSignature(
    mirrorId: string,
    timestamp: string,
    sequence: string,
    rawBody: Buffer,
    signature: string,
    publicKey: string,
): boolean {
    try {
        const signatureBytes = Buffer.from(signature, "base64");
        if (signatureBytes.length !== 64) return false;

        const key = createPublicKey({
            key: Buffer.from(publicKey, "base64"),
            format: "der",
            type: "spki",
        });
        return verify(null, mirrorSignatureInput(mirrorId, timestamp, sequence, rawBody), key, signatureBytes);
    } catch {
        return false;
    }
}

export async function buildMirrorReport(reportedAt = Date.now()): Promise<MirrorReport> {
    const [postgresHealthy, redisHealthy, heartbeat, postgresSyncLagSeconds, diskUsedPercent, traffic] = await Promise.all([
        checkPostgres(),
        checkRedis(),
        readHeartbeat(reportedAt),
        readPostgresSyncLag(),
        readDiskUsedPercent(),
        nginxQpsSampler.sample(config.mirrorStatus.reporter.nginxVts),
    ]);

    return {
        version: MIRROR_REPORT_PROTOCOL_VERSION,
        reportedAt,
        role: getServiceRole(config.mode),
        commit: String((global as any)?.HEADCOMMIT ?? "unknown").slice(0, 128),
        uptimeSeconds: Math.floor(process.uptime()),
        traffic,
        dependencies: {
            api: true,
            postgres: postgresHealthy,
            redis: redisHealthy,
        },
        data: {
            ...heartbeat,
            postgresSyncLagSeconds,
        },
        resources: {
            cpuUsedPercent: readCpuUsedPercent(),
            memoryUsedPercent: roundPercent((1 - os.freemem() / os.totalmem()) * 100),
            diskUsedPercent,
        },
        capacity: {
            egressLimitMbps: finiteNumberOrNull(config.mirrorStatus.reporter.egressLimitMbps),
        },
    };
}

export function sendMirrorReport(): Promise<void> {
    if (reportInFlight === null) {
        reportInFlight = sendMirrorReportOnce().finally(() => {
            reportInFlight = null;
        });
    }
    return reportInFlight;
}

async function sendMirrorReportOnce(): Promise<void> {
    const reporter = config.mirrorStatus.reporter;
    const privateKey = loadPrivateKey(reporter.privateKey);
    const reportedAt = Date.now();
    const sequence = nextSequence(reportedAt);
    const report = await buildMirrorReport(reportedAt);
    const rawBody = Buffer.from(JSON.stringify(report), "utf8");
    const timestampHeader = String(reportedAt);
    const sequenceHeader = String(sequence);
    const signature = signMirrorReport(reporter.mirrorId, timestampHeader, sequenceHeader, rawBody, privateKey);

    await Promise.all(
        reporter.collectors.map(async (collector) => {
            try {
                const response = await axios.post(collector, rawBody, {
                    timeout: 10000,
                    maxRedirects: 0,
                    maxBodyLength: config.mirrorStatus.collector.maxBodyBytes,
                    headers: {
                        "Content-Type": "application/json",
                        "X-Mirror-ID": reporter.mirrorId,
                        "X-Mirror-Timestamp": timestampHeader,
                        "X-Mirror-Sequence": sequenceHeader,
                        "X-Mirror-Signature": signature,
                    },
                    transformRequest: [(body) => body],
                    validateStatus: () => true,
                });
                if (response.status < 200 || response.status >= 300) {
                    Logger.warn("Mirror report rejected", { collector, status: response.status });
                }
            } catch (error) {
                Logger.warn("Mirror report failed", { collector, error: String(error) });
            }
        }),
    );
}

export function startMirrorStatusReporter(): void {
    if (!config.mirrorStatus.reporter.enabled || reporterTimer) return;

    const reporter = config.mirrorStatus.reporter;
    if (!reporter.mirrorId || !reporter.privateKey || reporter.collectors.length === 0) {
        Logger.error("Mirror reporter is enabled but mirrorId, privateKey, or collectors is missing");
        return;
    }

    try {
        loadPrivateKey(reporter.privateKey);
        reporter.collectors.forEach(validateCollectorUrl);
    } catch (error) {
        Logger.error(`Mirror reporter configuration is invalid: ${error}`);
        return;
    }

    const intervalMs = Math.max(10, reporter.intervalSeconds) * 1000;
    void sendMirrorReport().catch((error) => Logger.error(`Initial mirror report failed: ${error}`));
    reporterTimer = setInterval(() => {
        void sendMirrorReport().catch((error) => Logger.error(`Mirror report failed: ${error}`));
    }, intervalMs);
    reporterTimer.unref();
}

export function stopMirrorStatusReporter(): void {
    if (reporterTimer) clearInterval(reporterTimer);
    reporterTimer = null;
    nginxQpsSampler.reset();
}

export async function acceptMirrorReport(
    mirrorId: string,
    timestamp: string,
    sequence: string,
    signature: string,
    rawBody: Buffer,
    parsedBody: unknown,
    now = Date.now(),
): Promise<{ acceptedAt: number }> {
    const collector = config.mirrorStatus.collector;
    if (!collector.enabled) throw new MirrorReportError(404, "collector_disabled");
    if (!config.redis?.enabled) throw new MirrorReportError(503, "redis_unavailable");
    if (rawBody.length > collector.maxBodyBytes) throw new MirrorReportError(413, "report_too_large");
    if (!validMirrorId(mirrorId)) throw new MirrorReportError(400, "invalid_mirror_id");

    const timestampNumber = parseHeaderInteger(timestamp);
    const sequenceNumber = parseHeaderInteger(sequence);
    if (timestampNumber === null || sequenceNumber === null) throw new MirrorReportError(400, "invalid_timestamp_or_sequence");
    if (Math.abs(now - timestampNumber) > collector.clockSkewSeconds * 1000) {
        throw new MirrorReportError(401, "expired_report");
    }

    const registration = await getMirrorRegistration(mirrorId);
    if (!registration) throw new MirrorReportError(401, "unknown_mirror");
    if (!verifyMirrorReportSignature(mirrorId, timestamp, sequence, rawBody, signature, registration.publicKey)) {
        throw new MirrorReportError(401, "invalid_signature");
    }

    const report = parseMirrorReport(parsedBody, timestampNumber);
    const sequenceAccepted = await acceptSequence(mirrorId, sequenceNumber, collector.sequenceTtlSeconds);
    if (!sequenceAccepted) throw new MirrorReportError(409, "replayed_report");

    const requestCount = Number(await redis.sendCommand(["INCR", mirrorRateKey(mirrorId, now)]));
    if (requestCount === 1) {
        await redis.sendCommand(["EXPIRE", mirrorRateKey(mirrorId, now), "120"]);
    }
    if (requestCount > collector.rateLimitPerMinute) throw new MirrorReportError(429, "report_rate_limited");

    const storedReport: StoredMirrorReport = { acceptedAt: now, report };
    await redis.setEx(mirrorReportKey(mirrorId), collector.reportTtlSeconds, JSON.stringify(storedReport));
    return { acceptedAt: now };
}

export async function getPublicMirrorStatus(now = Date.now()): Promise<Record<string, unknown>> {
    if (!config.mirrorStatus.collector.enabled) throw new MirrorReportError(404, "collector_disabled");
    if (!config.redis?.enabled) throw new MirrorReportError(503, "redis_unavailable");

    const registrations = (await db.prepare(
        "all",
        `SELECT "mirrorId", "url" FROM "mirrors"
         WHERE "enabled" = 1
         ORDER BY "displayOrder" ASC, "mirrorId" ASC`,
    )) as Array<Pick<MirrorRegistration, "mirrorId" | "url">>;

    const nodes = await Promise.all(
        registrations.map(async (registration) => {
            const rawReport = await redis.get(mirrorReportKey(registration.mirrorId));
            const stored = parseStoredReport(rawReport);
            const reportAgeSeconds = stored === null ? null : Math.max(0, Math.floor((now - stored.acceptedAt) / 1000));
            const online = stored !== null && reportAgeSeconds <= config.mirrorStatus.collector.reportTtlSeconds;

            return {
                id: registration.mirrorId,
                url: registration.url,
                online,
                lastReportAt: stored === null ? null : new Date(stored.acceptedAt).toISOString(),
                reportAgeSeconds,
                role: stored?.report.role ?? null,
                uptimeSeconds: stored?.report.uptimeSeconds ?? null,
                dependencies: stored?.report.dependencies ?? null,
                data: stored?.report.data ?? null,
                resources: stored?.report.resources ?? null,
                capacity: stored?.report.capacity ?? null,
                traffic: stored?.report.traffic ?? null,
            };
        }),
    );

    return {
        protocolVersion: MIRROR_REPORT_PROTOCOL_VERSION,
        generatedAt: new Date(now).toISOString(),
        reportTtlSeconds: config.mirrorStatus.collector.reportTtlSeconds,
        nodes,
    };
}

export class MirrorReportError extends Error {
    constructor(
        public readonly status: number,
        public readonly code: string,
    ) {
        super(code);
    }
}

async function getMirrorRegistration(mirrorId: string): Promise<MirrorRegistration | null> {
    const row = (await db.prepare(
        "get",
        `SELECT "mirrorId", "url", "publicKey" FROM "mirrors"
         WHERE "mirrorId" = ? AND "enabled" = 1`,
        [mirrorId],
    )) as MirrorRegistration | undefined;
    return row ?? null;
}

async function acceptSequence(mirrorId: string, sequence: number, ttlSeconds: number): Promise<boolean> {
    const result = await redis.sendCommand([
        "EVAL",
        `local previous = redis.call('GET', KEYS[1])
         if previous and tonumber(ARGV[1]) <= tonumber(previous) then return 0 end
         redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
         return 1`,
        "1",
        mirrorSequenceKey(mirrorId),
        String(sequence),
        String(ttlSeconds),
    ]);
    return Number(result) === 1;
}

function parseMirrorReport(value: unknown, headerTimestamp: number): MirrorReport {
    if (!isObject(value)) throw new MirrorReportError(400, "invalid_report");
    const dependencies = value.dependencies;
    const data = value.data;
    const resources = value.resources;
    const capacity = value.capacity;
    if (!isObject(dependencies) || !isObject(data) || !isObject(resources) || !isObject(capacity)) {
        throw new MirrorReportError(400, "invalid_report");
    }

    const role = value.role;
    if (role !== "primary" && role !== "mirror" && role !== "community-mirror") {
        throw new MirrorReportError(400, "invalid_report");
    }
    if (
        value.version !== MIRROR_REPORT_PROTOCOL_VERSION ||
        value.reportedAt !== headerTimestamp ||
        typeof value.commit !== "string" ||
        value.commit.length === 0 ||
        value.commit.length > 128 ||
        !validNonNegativeInteger(value.uptimeSeconds) ||
        dependencies.api !== true ||
        typeof dependencies.postgres !== "boolean" ||
        !(typeof dependencies.redis === "boolean" || dependencies.redis === null) ||
        !validNullableTimestamp(data.heartbeatUpdatedAt) ||
        !validNullableNonNegativeNumber(data.heartbeatAgeSeconds) ||
        !(typeof data.stale === "boolean" || data.stale === null) ||
        !validNullableNonNegativeNumber(data.postgresSyncLagSeconds ?? null) ||
        !validNullablePercent(resources.cpuUsedPercent) ||
        !validNullablePercent(resources.memoryUsedPercent) ||
        !validNullablePercent(resources.diskUsedPercent) ||
        !validNullableRange(capacity.egressLimitMbps, 0, 100000)
    ) {
        throw new MirrorReportError(400, "invalid_report");
    }

    return {
        version: MIRROR_REPORT_PROTOCOL_VERSION,
        reportedAt: headerTimestamp,
        role,
        commit: value.commit,
        uptimeSeconds: value.uptimeSeconds,
        traffic: parseTraffic(value.traffic, headerTimestamp),
        dependencies: {
            api: true,
            postgres: dependencies.postgres,
            redis: dependencies.redis,
        },
        data: {
            heartbeatUpdatedAt: data.heartbeatUpdatedAt,
            heartbeatAgeSeconds: data.heartbeatAgeSeconds,
            stale: data.stale,
            postgresSyncLagSeconds: data.postgresSyncLagSeconds ?? null,
        },
        resources: {
            cpuUsedPercent: resources.cpuUsedPercent,
            memoryUsedPercent: resources.memoryUsedPercent,
            diskUsedPercent: resources.diskUsedPercent,
        },
        capacity: {
            egressLimitMbps: capacity.egressLimitMbps,
        },
    };
}

function parseTraffic(value: unknown, reportedAt: number): NginxQpsSample | null {
    // Reports from older nodes do not contain traffic metrics.
    if (value === undefined || value === null) return null;
    if (
        !isObject(value) ||
        !validNonNegativeInteger(value.requestCount) ||
        !validNonNegativeInteger(value.windowStartedAt) ||
        !validNonNegativeInteger(value.windowEndedAt) ||
        typeof value.windowSeconds !== "number" ||
        !Number.isFinite(value.windowSeconds) ||
        value.windowSeconds < MIN_QPS_WINDOW_SECONDS ||
        value.windowSeconds > MAX_QPS_WINDOW_SECONDS ||
        Math.abs((value.windowEndedAt - value.windowStartedAt) / 1000 - value.windowSeconds) > 2 ||
        Math.abs(value.windowEndedAt - reportedAt) > 5000 ||
        typeof value.qps1m !== "number" ||
        !Number.isFinite(value.qps1m) ||
        value.qps1m !== Math.round((value.requestCount / value.windowSeconds) * 1000) / 1000
    ) {
        throw new MirrorReportError(400, "invalid_traffic_metrics");
    }
    const hasBandwidth = value.outBytes !== undefined || value.egressMbps1m !== undefined;
    if (
        hasBandwidth &&
        (!validNonNegativeInteger(value.outBytes) ||
            typeof value.egressMbps1m !== "number" ||
            !Number.isFinite(value.egressMbps1m) ||
            value.egressMbps1m !== calculateEgressMbps(value.outBytes as number, value.windowSeconds))
    ) {
        throw new MirrorReportError(400, "invalid_traffic_metrics");
    }
    return {
        ...(hasBandwidth ? { outBytes: value.outBytes as number, egressMbps1m: value.egressMbps1m as number } : {}),
        qps1m: value.qps1m,
        requestCount: value.requestCount,
        windowSeconds: value.windowSeconds,
        windowStartedAt: value.windowStartedAt,
        windowEndedAt: value.windowEndedAt,
    };
}

function parseStoredReport(rawReport: string | null): StoredMirrorReport | null {
    if (!rawReport) return null;
    try {
        const value = JSON.parse(rawReport) as StoredMirrorReport;
        if (!validNonNegativeInteger(value.acceptedAt)) return null;
        return {
            acceptedAt: value.acceptedAt,
            report: parseMirrorReport(value.report, value.report.reportedAt),
        };
    } catch {
        return null;
    }
}

async function checkPostgres(): Promise<boolean> {
    try {
        await Promise.all([
            promiseOrTimeout(db.prepare("get", "SELECT 1 AS ready"), 1000),
            promiseOrTimeout(privateDB.prepare("get", "SELECT 1 AS ready"), 1000),
        ]);
        return true;
    } catch {
        return false;
    }
}

async function checkRedis(): Promise<boolean | null> {
    if (!config.redis?.enabled) return null;
    try {
        await promiseOrTimeout(redis.sendCommand(["PING"]), 1000);
        return true;
    } catch {
        return false;
    }
}

async function readHeartbeat(now: number): Promise<MirrorReport["data"]> {
    try {
        const row = (await promiseOrTimeout(db.prepare("get", "SELECT value FROM config WHERE key = ?", [MIRROR_HEARTBEAT_KEY]), 1000)) as
            { value?: string } | undefined;
        const updatedAt = Number(row?.value);
        if (!Number.isFinite(updatedAt) || updatedAt <= 0) {
            return {
                heartbeatUpdatedAt: null,
                heartbeatAgeSeconds: null,
                stale: null,
                postgresSyncLagSeconds: null,
            };
        }
        const ageSeconds = Math.max(0, Math.floor((now - updatedAt) / 1000));
        return {
            heartbeatUpdatedAt: updatedAt,
            heartbeatAgeSeconds: ageSeconds,
            stale: ageSeconds > config.mirror.maxStalenessSeconds,
            postgresSyncLagSeconds: null,
        };
    } catch {
        return {
            heartbeatUpdatedAt: null,
            heartbeatAgeSeconds: null,
            stale: null,
            postgresSyncLagSeconds: null,
        };
    }
}

async function readPostgresSyncLag(): Promise<number | null> {
    if (getServiceRole(config.mode) !== "mirror" || !config.mirrorStatus.reporter.subscriptionName) return null;

    try {
        const row = (await promiseOrTimeout(
            db.prepare(
                "get",
                `SELECT EXTRACT(EPOCH FROM (clock_timestamp() - last_msg_receipt_time)) AS "lagSeconds"
                 FROM pg_stat_subscription
                 WHERE subname = ? AND pid IS NOT NULL`,
                [config.mirrorStatus.reporter.subscriptionName],
            ),
            1000,
        )) as { lagSeconds?: number } | undefined;
        const lagSeconds = Number(row?.lagSeconds);
        if (!Number.isFinite(lagSeconds) || lagSeconds < 0) return null;
        return Math.round(lagSeconds * 1000) / 1000;
    } catch {
        return null;
    }
}

async function readDiskUsedPercent(): Promise<number | null> {
    try {
        const stats = await statfs("/", { bigint: true });
        if (stats.blocks === 0n) return null;
        return roundPercent((Number(stats.blocks - stats.bavail) / Number(stats.blocks)) * 100);
    } catch {
        return null;
    }
}

function readCpuSnapshot(): CpuSnapshot {
    return os.cpus().reduce(
        (snapshot, cpu) => {
            const total = Object.values(cpu.times).reduce((sum, value) => sum + value, 0);
            snapshot.idle += cpu.times.idle;
            snapshot.total += total;
            return snapshot;
        },
        { idle: 0, total: 0 },
    );
}

function readCpuUsedPercent(): number | null {
    const current = readCpuSnapshot();
    const idleDelta = current.idle - previousCpuSnapshot.idle;
    const totalDelta = current.total - previousCpuSnapshot.total;
    previousCpuSnapshot = current;
    if (totalDelta <= 0) return null;
    return roundPercent((1 - idleDelta / totalDelta) * 100);
}

function loadPrivateKey(privateKey: string): KeyObject {
    return createPrivateKey({
        key: Buffer.from(privateKey, "base64"),
        format: "der",
        type: "pkcs8",
    });
}

function validateCollectorUrl(collector: string): void {
    const url = new URL(collector);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.pathname !== "/api/mirror/report") {
        throw new Error(`Invalid collector URL: ${collector}`);
    }
}

function nextSequence(now: number): number {
    lastSequence = Math.max(now, lastSequence + 1);
    return lastSequence;
}

function parseHeaderInteger(value: string): number | null {
    if (!/^[0-9]{1,16}$/.test(value)) return null;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function validMirrorId(value: string): boolean {
    return /^[a-zA-Z0-9._:-]{1,128}$/.test(value);
}

function isObject(value: unknown): value is Record<string, any> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validNonNegativeInteger(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validNullableTimestamp(value: unknown): value is number | null {
    return value === null || validNonNegativeInteger(value);
}

function validNullableNonNegativeNumber(value: unknown): value is number | null {
    return value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0);
}

function validNullablePercent(value: unknown): value is number | null {
    return validNullableRange(value, 0, 100);
}

function validNullableRange(value: unknown, minimum: number, maximum: number): value is number | null {
    return value === null || (typeof value === "number" && Number.isFinite(value) && value >= minimum && value <= maximum);
}

function finiteNumberOrNull(value: unknown): number | null {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function roundPercent(value: number): number | null {
    if (!Number.isFinite(value)) return null;
    return Math.round(Math.min(100, Math.max(0, value)) * 10) / 10;
}
