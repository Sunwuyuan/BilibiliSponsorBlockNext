import fs from "fs";
import path from "path";

interface OtelConfig {
    enabled: boolean;
    serviceName: string;
    baseEndpoint: string;
    headers: Record<string, string>;
    traces: boolean;
    metrics: boolean;
    metricsIntervalMs: number;
}

function parseHeaders(raw: string): Record<string, string> {
    const headers: Record<string, string> = {};
    if (!raw) return headers;
    for (const part of String(raw).split(",")) {
        const [key, ...v] = part.trim().split("=");
        if (key?.trim()) headers[key.trim()] = v.join("=").trim();
    }
    return headers;
}

function stripTrailingSlash(url: string): string {
    return url.replace(/\/+$/, "");
}

function loadOtelConfig(): OtelConfig {
    const defaults: OtelConfig = {
        enabled: false,
        serviceName: "SponsorBlockServer",
        baseEndpoint: "http://localhost:4318",
        headers: {},
        traces: true,
        metrics: true,
        metricsIntervalMs: 60000,
    };

    try {
        const configFile = process.env.TEST_POSTGRES ? "test/config/postgres.json" : "config.json";
        const raw = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), configFile)).toString("utf8"));
        const otel = raw?.otel ?? {};

        const enabled =
            otel.enabled === true ||
            process.env.OTEL_ENABLED === "true" ||
            process.env.OTEL_ENABLED === "1" ||
            Boolean(process.env.OTEL_EXPORTER_OTLP_ENDPOINT);

        const serviceName = process.env.OTEL_SERVICE_NAME || otel.serviceName || defaults.serviceName;

        const baseEndpoint = stripTrailingSlash(process.env.OTEL_EXPORTER_OTLP_ENDPOINT || otel.endpoint || defaults.baseEndpoint);

        const headers = parseHeaders(process.env.OTEL_EXPORTER_OTLP_HEADERS || otel.headers || "");

        const traces = otel.traces !== false;
        const metrics = otel.metrics !== false;
        const metricsIntervalMs = otel.metricsIntervalMs ?? defaults.metricsIntervalMs;

        return { enabled, serviceName, baseEndpoint, headers, traces, metrics, metricsIntervalMs };
    } catch {
        return defaults;
    }
}

const otelConfig = loadOtelConfig();

if (otelConfig.enabled) {
    const { NodeSDK } = module.require("@opentelemetry/sdk-node") as typeof import("@opentelemetry/sdk-node");
    const { getNodeAutoInstrumentations } = module.require(
        "@opentelemetry/auto-instrumentations-node",
    ) as typeof import("@opentelemetry/auto-instrumentations-node");
    const { OTLPTraceExporter } = module.require(
        "@opentelemetry/exporter-trace-otlp-http",
    ) as typeof import("@opentelemetry/exporter-trace-otlp-http");
    const { OTLPMetricExporter } = module.require(
        "@opentelemetry/exporter-metrics-otlp-http",
    ) as typeof import("@opentelemetry/exporter-metrics-otlp-http");
    const { PeriodicExportingMetricReader } = module.require("@opentelemetry/sdk-metrics") as typeof import("@opentelemetry/sdk-metrics");

    const sharedExporterOptions = {
        headers: Object.keys(otelConfig.headers).length ? otelConfig.headers : undefined,
    };

    const sdkOptions: ConstructorParameters<typeof NodeSDK>[0] = {
        serviceName: otelConfig.serviceName,
        instrumentations: [getNodeAutoInstrumentations()],
    };

    if (otelConfig.traces) {
        sdkOptions.traceExporter = new OTLPTraceExporter({
            url: `${otelConfig.baseEndpoint}/v1/traces`,
            ...sharedExporterOptions,
        });
    }

    if (otelConfig.metrics) {
        sdkOptions.metricReader = new PeriodicExportingMetricReader({
            exporter: new OTLPMetricExporter({
                url: `${otelConfig.baseEndpoint}/v1/metrics`,
                ...sharedExporterOptions,
            }),
            exportIntervalMillis: otelConfig.metricsIntervalMs,
        });
    }

    const sdk = new NodeSDK(sdkOptions);
    sdk.start();

    // eslint-disable-next-line no-console
    console.log(
        `[OTel] Started. service=${otelConfig.serviceName} endpoint=${otelConfig.baseEndpoint}` +
            ` traces=${otelConfig.traces} metrics=${otelConfig.metrics}`,
    );
}
