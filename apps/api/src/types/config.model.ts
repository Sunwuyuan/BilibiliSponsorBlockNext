import { PoolConfig } from "pg";
import * as redis from "redis";
import type { CategoryRegistry } from "../config/categoryDefinitions";

export type RuntimeMode = "" | "development" | "test" | "production" | "mirror" | "community-mirror" | "init-db-and-exit";

export type ServiceRole = "primary" | "mirror" | "community-mirror";

export interface CloudflareCacheConfig {
    enabled: boolean;
    zoneId: string;
    apiToken: string;
    purgeBatchSize: number;
    purgeBatchDelayMs: number;
    purgeMinIntervalMs: number;
    purgeRetryMs: number;
}

export interface MirrorStatusConfig {
    reporter: {
        enabled: boolean;
        mirrorId: string;
        privateKey: string;
        collectors: string[];
        subscriptionName?: string;
        intervalSeconds: number;
        egressLimitMbps: number | null;
        nginxVts: {
            enabled: boolean;
            url: string;
            socketPath: string;
        };
    };
    collector: {
        enabled: boolean;
        reportTtlSeconds: number;
        sequenceTtlSeconds: number;
        clockSkewSeconds: number;
        maxBodyBytes: number;
        rateLimitPerMinute: number;
    };
}

interface RedisConfig extends redis.RedisClientOptions {
    enabled: boolean;
    expiryTime: number;
    getTimeout: number;
    maxConnections: number;
    maxWriteConnections: number;
    stopWritingAfterResponseTime: number;
    responseTimePause: number;
    disableHashCache: boolean;
    clientCacheSize: number;
    useCompression: boolean;
    dragonflyMode: boolean;
}

interface RedisReadOnlyConfig extends redis.RedisClientOptions {
    enabled: boolean;
    weight: number;
}

export interface CustomPostgresConfig extends PoolConfig {
    enabled: boolean;
    maxTries: number;
    db: string;
    /** Legacy config, accepted only when equal to db. */
    privateDB?: string;
}

export interface CustomWritePostgresConfig extends CustomPostgresConfig {
    maxActiveRequests: number;
    timeout: number;
    highLoadThreshold: number;
    redisTimeoutThreshold: number;
}

export interface CustomPostgresReadOnlyConfig extends CustomPostgresConfig {
    weight: number;
    readTimeout: number;
    fallbackOnFail: boolean;
    stopRetryThreshold: number;
}

export interface SBSConfig {
    contributionStats?: { enabled: boolean; collectionStartedAt: string | null };
    ota: { enabled: boolean; bundled?: boolean };
    [index: string]: any;
    port: number;
    mockPort?: number;
    globalSalt: string;
    adminUserID: string;
    newLeafURLs?: string[];
    youtubeDataApiKey?: string;
    neuralBlockURL?: string;
    ContentCheckApiKey?: string;
    ContentCheckApiSecret?: string;
    usernameModerationApiURL?: string;
    usernameModerationApiKey?: string;
    usernameModerationApiModel?: string;
    bilibiliApiURL: string;
    bilibiliFallbackApiURL?: string;
    cidReplacement: {
        apiProxyURL?: string;
        cdnFallbackProxyURL?: string;
        cdnTLSMaxVersion?: "" | "TLSv1.2" | "TLSv1.3";
        enabled: boolean;
        cacheDirectory: string;
        cacheMaxBytes: number;
        cacheMaxEntries: number;
    };
    minReputationToSubmitFiller: number;
    userCounterURL?: string;
    userCounterRatio: number;
    db: string;
    privateDB: string;
    createDatabaseIfNotExist: boolean;
    schemaFolder: string;
    dbSchema: string;
    privateDBSchema: string;
    mode: RuntimeMode;
    readOnly: boolean;
    mirror: {
        maxStalenessSeconds: number;
    };
    mirrorStatus: MirrorStatusConfig;
    webhooks: WebhookConfig[];
    categories: CategoryRegistry;
    /** @deprecated Compatibility snapshot; configure categories instead. */
    categoryList: string[];
    /** @deprecated Compatibility snapshot; configure categories instead. */
    categorySupport: Record<string, string[]>;
    maxTitleLength: number;
    maxNumberOfActiveWarnings: number;
    hoursAfterWarningExpires: number;
    rateLimit: {
        vote: RateLimitConfig;
        view: RateLimitConfig;
    };
    maximumPrefix?: string;
    redis?: RedisConfig;
    redisRead?: RedisReadOnlyConfig;
    redisRateLimit: boolean;
    maxRewardTimePerSegmentInSeconds?: number;
    postgres?: CustomWritePostgresConfig;
    postgresReadOnly?: CustomPostgresReadOnlyConfig;
    postgresPrivateMax?: number;
    dumpDatabase?: DumpDatabase;
    diskCacheURL: string;
    crons: CronJobOptions;
    patreon: {
        clientId: string;
        clientSecret: string;
        minPrice: number;
        redirectUri: string;
    };
    gumroad: {
        productPermalinks: string[];
    };
    tokenSeed: string;
    minUserIDLength: number;
    useCacheForSegmentGroups: boolean;
    maxConnections: number;
    maxResponseTime: number;
    maxResponseTimeWhileLoadingCache: number;
    otel: {
        enabled: boolean;
        serviceName?: string;
        /** Base OTLP endpoint, e.g. https://xxx.betterstackdata.com — /v1/traces, /v1/metrics, /v1/logs are appended automatically */
        endpoint?: string;
        /** Comma-separated headers, e.g. "Authorization=Bearer xxx" */
        headers?: string;
        traces?: boolean;
        metrics?: boolean;
        /** Metric export interval in milliseconds, default 60000 */
        metricsIntervalMs?: number;
    };
    cloudflareCache: CloudflareCacheConfig;
}

export interface WebhookConfig {
    url: string;
    key: string;
    scopes: string[];
}

export interface RateLimitConfig {
    passOnStoreError?: boolean;
    windowMs: number;
    max: number;
    message: string;
    statusCode: number;
}

export interface PostgresConfig {
    dbSchemaFileName: string;
    dbSchemaFolder: string;
    fileNamePrefix: string;
    readOnly: boolean;
    createDbIfNotExists: boolean;
    enableWalCheckpointNumber: boolean;
    postgres: PoolConfig;
}

export interface DumpDatabase {
    enabled: boolean;
    minTimeBetweenMs: number;
    appExportPath: string;
    tables: DumpDatabaseTable[];
    s3Upload?: {
        enabled: boolean;
        endpoint: string;
        bucket: string;
        accessKeyId: string;
        secretAccessKey: string;
        region: string;
        path?: string;
    };
}

export interface DumpDatabaseTable {
    name: string;
    order?: string;
}

export interface CronJobDefault {
    schedule: string;
}

export interface CronJobOptions {
    enabled: boolean;
    downvoteSegmentArchive: CronJobDefault & DownvoteSegmentArchiveCron;
}

export interface DownvoteSegmentArchiveCron {
    voteThreshold: number;
    timeThresholdInDays: number;
}
