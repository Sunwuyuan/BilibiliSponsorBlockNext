// Package telemetry provides optional OTLP/HTTP server-request instrumentation.
package telemetry

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/felixge/httpsnoop"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/exporters/otlp/otlpmetric/otlpmetrichttp"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp"
	"go.opentelemetry.io/otel/metric"
	"go.opentelemetry.io/otel/propagation"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/trace"
)

type config struct {
	Enabled                        bool
	ServiceName, Endpoint, Headers string
	Traces, Metrics                bool
	MetricsIntervalMs              int64
}

func loadConfig(paths ...string) config {
	defaults := config{ServiceName: "SponsorBlockServer", Endpoint: "http://localhost:4318", Traces: true, Metrics: true, MetricsIntervalMs: 60000}
	file := struct{ Otel config }{defaults}
	path := "config.json"
	if os.Getenv("TEST_POSTGRES") != "" {
		path = "test/config/postgres.json"
	}
	if len(paths) > 0 {
		path = paths[0]
	}
	b, err := os.ReadFile(path)
	if err != nil || json.Unmarshal(b, &file) != nil {
		return defaults
	}
	c := file.Otel
	if v := os.Getenv("OTEL_ENABLED"); v == "1" || v == "true" {
		c.Enabled = true
	}
	if v := os.Getenv("OTEL_EXPORTER_OTLP_ENDPOINT"); v != "" {
		c.Enabled, c.Endpoint = true, v
	}
	if v := os.Getenv("OTEL_SERVICE_NAME"); v != "" {
		c.ServiceName = v
	}
	if v := os.Getenv("OTEL_EXPORTER_OTLP_HEADERS"); v != "" {
		c.Headers = v
	}
	if c.Endpoint == "" {
		c.Endpoint = defaults.Endpoint
	}
	if c.ServiceName == "" {
		c.ServiceName = defaults.ServiceName
	}
	return c
}

// Setup returns middleware and a shutdown function that flushes enabled exporters.
func Setup(ctx context.Context, paths ...string) (wrap func(http.Handler) http.Handler, shutdown func(context.Context) error, err error) {
	c := loadConfig(paths...)
	if !c.Enabled || (!c.Traces && !c.Metrics) {
		return func(h http.Handler) http.Handler { return h }, func(context.Context) error { return nil }, nil
	}
	u, err := url.Parse(c.Endpoint)
	if err != nil || u.Hostname() == "" || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return nil, nil, errors.New("invalid telemetry HTTP endpoint")
	}
	interval := time.Duration(c.MetricsIntervalMs) * time.Millisecond
	if c.Metrics && (interval <= 0 || interval.Milliseconds() != c.MetricsIntervalMs) {
		return nil, nil, errors.New("invalid telemetry metrics interval")
	}
	headers := map[string]string{}
	for _, part := range strings.Split(c.Headers, ",") {
		key, value, _ := strings.Cut(part, "=")
		if key = strings.TrimSpace(key); key != "" {
			headers[key] = strings.TrimSpace(value)
		}
	}
	base := strings.TrimRight(c.Endpoint, "/")
	res := resource.NewSchemaless(attribute.String("service.name", c.ServiceName))
	var tracer trace.Tracer
	var duration metric.Float64Histogram
	var stops []func(context.Context) error
	shutdown = func(ctx context.Context) error {
		var err error
		for _, stop := range stops {
			err = errors.Join(err, stop(ctx))
		}
		return err
	}
	if c.Traces {
		exporter, err := otlptracehttp.New(ctx, otlptracehttp.WithEndpointURL(base+"/v1/traces"), otlptracehttp.WithHeaders(headers))
		if err != nil {
			return nil, nil, errors.New("cannot initialize telemetry trace exporter")
		}
		provider := sdktrace.NewTracerProvider(sdktrace.WithResource(res), sdktrace.WithBatcher(exporter))
		tracer = provider.Tracer("bsb/goapi")
		stops = append(stops, provider.Shutdown)
	}
	if c.Metrics {
		exporter, err := otlpmetrichttp.New(ctx, otlpmetrichttp.WithEndpointURL(base+"/v1/metrics"), otlpmetrichttp.WithHeaders(headers))
		if err != nil {
			_ = shutdown(ctx)
			return nil, nil, errors.New("cannot initialize telemetry metric exporter")
		}
		reader := sdkmetric.NewPeriodicReader(exporter, sdkmetric.WithInterval(interval))
		provider := sdkmetric.NewMeterProvider(sdkmetric.WithResource(res), sdkmetric.WithReader(reader))
		stops = append(stops, provider.Shutdown)
		duration, err = provider.Meter("bsb/goapi").Float64Histogram("http.server.request.duration", metric.WithUnit("s"), metric.WithExplicitBucketBoundaries(.005, .01, .025, .05, .075, .1, .25, .5, .75, 1, 2.5, 5, 7.5, 10))
		if err != nil {
			_ = shutdown(ctx)
			return nil, nil, err
		}
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			method := r.Method
			switch method {
			case "GET", "POST", "OPTIONS", "HEAD", "PATCH", "PUT", "DELETE", "TRACE", "CONNECT":
			default:
				method = "_OTHER"
			}
			ctx := r.Context()
			var span trace.Span
			if tracer != nil {
				// Only traceparent is propagated. Baggage and tracestate can contain caller data.
				parent := propagation.MapCarrier{"traceparent": r.Header.Get("traceparent")}
				ctx = propagation.TraceContext{}.Extract(ctx, parent)
				ctx, span = tracer.Start(ctx, method, trace.WithSpanKind(trace.SpanKindServer))
				defer span.End()
				r = r.WithContext(ctx)
			}
			start := time.Now()
			status := http.StatusInternalServerError
			defer func() {
				attrs := [...]attribute.KeyValue{attribute.String("http.request.method", method), attribute.Int("http.response.status_code", status)}
				if span != nil {
					span.SetAttributes(attrs[:]...)
					if status >= 500 {
						span.SetStatus(codes.Error, "")
					}
				}
				if duration != nil {
					duration.Record(ctx, time.Since(start).Seconds(), metric.WithAttributes(attrs[:]...))
				}
			}()
			status = httpsnoop.CaptureMetrics(next, w, r).Code
		})
	}, shutdown, nil
}
