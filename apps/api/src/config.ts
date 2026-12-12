import fs from "fs";
import { SBSConfig } from "./types/config.model";
import packageJson from "../package.json";
import { applyServiceMode } from "./utils/serviceMode";
import { resolveCategories } from "./config/categoryDefinitions";

const isTestMode = process.env.npm_lifecycle_script === packageJson.scripts.test;
const configFile = process.env.TEST_POSTGRES ? "test/config/postgres.json" : isTestMode ? "test/config/sqlite.json" : "config.json";
export const config: SBSConfig = JSON.parse(fs.readFileSync(configFile).toString("utf8"));

// Normalize legacy connection settings before filling nested defaults.
migrate(config);
addDefaults(config, {
    contributionStats: { enabled: false, collectionStartedAt: null },
    port: 8080,
    db: "./databases/sponsorTimes.db",
    privateDB: "./databases/private.db",
    createDatabaseIfNotExist: true,
    schemaFolder: "./databases",
    dbSchema: "./databases/_sponsorTimes.db.sql",
    privateDBSchema: "./databases/_private.db.sql",
    readOnly: false,
    ota: { enabled: false },
    webhooks: [],
    maxTitleLength: 110,
    maxNumberOfActiveWarnings: 1,
    hoursAfterWarningExpires: 16300000,
    adminUserID: "",
    minReputationToSubmitFiller: 0,
    globalSalt: null,
    mode: "",
    mirror: {
        maxStalenessSeconds: 300,
    },
    mirrorStatus: {
        reporter: {
            enabled: false,
            mirrorId: "",
            privateKey: "",
            collectors: [],
            subscriptionName: "",
            intervalSeconds: 60,
            egressLimitMbps: null,
            nginxVts: {
                enabled: false,
                url: "http://127.0.0.1:9913/vts/format/json",
                socketPath: "",
            },
        },
        collector: {
            enabled: false,
            reportTtlSeconds: 180,
            sequenceTtlSeconds: 300,
            clockSkewSeconds: 120,
            maxBodyBytes: 16384,
            rateLimitPerMinute: 10,
        },
    },
    neuralBlockURL: null,
    usernameModerationApiURL: "",
    usernameModerationApiKey: "",
    usernameModerationApiModel: "",
    bilibiliApiURL: "https://api.bilibili.com",
    bilibiliFallbackApiURL: "",
    cidReplacement: {
        enabled: true,
        apiProxyURL: "",
        cdnFallbackProxyURL: "",
        cdnTLSMaxVersion: "TLSv1.2",
        cacheDirectory: "./databases/cache/cid",
        cacheMaxBytes: 256 * 1024 * 1024,
        cacheMaxEntries: 4096,
    },
    rateLimit: {
        vote: {
            windowMs: 900000,
            max: 15,
            message: "OK",
            statusCode: 200,
        },
        view: {
            windowMs: 900000,
            max: 10,
            statusCode: 200,
            message: "OK",
        },
    },
    userCounterURL: null,
    userCounterRatio: 10,
    newLeafURLs: null,
    maxRewardTimePerSegmentInSeconds: 600,
    poiMinimumStartTime: 2,
    postgres: {
        enabled: false,
        user: "",
        host: "",
        password: "",
        port: 5432,
        db: "sponsorTimes",
        max: 10,
        idleTimeoutMillis: 10000,
        maxTries: 3,
        maxActiveRequests: 0,
        timeout: 60000,
        highLoadThreshold: 10,
        redisTimeoutThreshold: 1000,
    },
    postgresReadOnly: {
        enabled: false,
        weight: 1,
        user: "",
        host: "",
        password: "",
        port: 5432,
        db: "sponsorTimes",
        readTimeout: 250,
        max: 10,
        idleTimeoutMillis: 10000,
        maxTries: 3,
        fallbackOnFail: true,
        stopRetryThreshold: 800,
    },
    postgresPrivateMax: 10,
    dumpDatabase: {
        enabled: false,
        minTimeBetweenMs: 180000,
        appExportPath: "./docker/database-export",
        tables: [
            {
                name: "sponsorTimes",
                order: "timeSubmitted",
            },
            {
                name: "userNames",
            },
            {
                name: "categoryVotes",
            },
            {
                name: "lockCategories",
            },
            {
                name: "warnings",
                order: "issueTime",
            },
            {
                name: "vipUsers",
            },
            {
                name: "unlistedVideos",
            },
            {
                name: "videoInfo",
            },
            {
                name: "cidMigrationLog",
            },
        ],
    },
    diskCacheURL: null,
    crons: null,
    redis: {
        enabled: false,
        database: 0,
        socket: {
            host: "",
            port: 0,
        },
        disableOfflineQueue: true,
        expiryTime: 24 * 60 * 60,
        getTimeout: 40,
        maxConnections: 15000,
        maxWriteConnections: 1000,
        commandsQueueMaxLength: 3000,
        stopWritingAfterResponseTime: 50,
        responseTimePause: 1000,
        disableHashCache: false,
        clientCacheSize: 2000,
        useCompression: false,
        dragonflyMode: false,
    },
    redisRead: {
        enabled: false,
        socket: {
            host: "",
            port: 0,
        },
        disableOfflineQueue: true,
        weight: 1,
    },
    redisRateLimit: true,
    patreon: {
        clientId: "",
        clientSecret: "",
        minPrice: 0,
        redirectUri: "https://sponsor.ajay.app/api/generateToken/patreon",
    },
    gumroad: {
        productPermalinks: ["sponsorblock"],
    },
    tokenSeed: "",
    minUserIDLength: 30,
    useCacheForSegmentGroups: false,
    maxConnections: 100,
    maxResponseTime: 1000,
    maxResponseTimeWhileLoadingCache: 2000,
    otel: {
        enabled: false,
        serviceName: "SponsorBlockServer",
        endpoint: "http://localhost:4318",
        headers: "",
        traces: true,
        metrics: true,
        metricsIntervalMs: 60000,
    },
    cloudflareCache: {
        enabled: false,
        zoneId: "",
        apiToken: "",
        purgeBatchSize: 100,
        purgeBatchDelayMs: 1000,
        purgeMinIntervalMs: 12000,
        purgeRetryMs: 30000,
    },
});
if (config.redis.database === undefined) config.redis.database = 0;
loadFromEnv(config);
migrate(config);
config.categories = resolveCategories(config);
// Compatibility snapshots for integrations still reading the legacy fields.
config.categoryList = Object.keys(config.categories).filter((name) => config.categories[name].enabled);
config.categorySupport = Object.fromEntries(Object.entries(config.categories).map(([name, definition]) => [name, [...definition.actions]]));
applyServiceMode(config);

// Add defaults
function addDefaults(config: Record<string, any>, defaults: Record<string, any>) {
    for (const key in defaults) {
        if (!Object.prototype.hasOwnProperty.call(config, key)) {
            config[key] = defaults[key];
        } else if (
            config[key] &&
            defaults[key] &&
            typeof config[key] === "object" &&
            typeof defaults[key] === "object" &&
            !Array.isArray(config[key]) &&
            !Array.isArray(defaults[key])
        ) {
            addDefaults(config[key], defaults[key]);
        }
    }
}

function migrate(config: SBSConfig) {
    // Redis change
    if (config.redis) {
        const redisConfig = config.redis as any;
        if (redisConfig.host || redisConfig.port) {
            config.redis.socket = {
                host: redisConfig.host,
                port: redisConfig.port,
            };
        }

        if (redisConfig.enable_offline_queue !== undefined) {
            config.disableOfflineQueue = !redisConfig.enable_offline_queue;
        }

        if (redisConfig.socket?.host && redisConfig.enabled === undefined) {
            redisConfig.enabled = true;
        }
    }

    if (config.postgres && config.postgres.user && config.postgres.enabled === undefined) {
        config.postgres.enabled = true;
    }

    if (typeof config.mirrorStatus?.reporter?.collectors === "string") {
        config.mirrorStatus.reporter.collectors = (config.mirrorStatus.reporter.collectors as unknown as string)
            .split(",")
            .map((collector) => collector.trim())
            .filter(Boolean);
    }
}

function loadFromEnv(config: SBSConfig, prefix = "") {
    for (const key in config) {
        const fullKey = (prefix ? `${prefix}_` : "") + key;
        const data = config[key];

        if (data && typeof data === "object" && !Array.isArray(data)) {
            loadFromEnv(data, fullKey);
        } else if (process.env[fullKey]) {
            const value = process.env[fullKey];
            if (value !== "" && !isNaN(value as unknown as number)) {
                config[key] = parseFloat(value);
            } else if (value.toLowerCase() === "true" || value.toLowerCase() === "false") {
                config[key] = value === "true";
            } else if (key === "newLeafURLs") {
                config[key] = [value];
            } else {
                config[key] = value;
            }
        }
    }
}
