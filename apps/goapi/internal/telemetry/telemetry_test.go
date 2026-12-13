package telemetry

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"go.opentelemetry.io/otel/trace"
)

func TestRequestExports(t *testing.T) {
	t.Chdir(t.TempDir())
	t.Setenv("TEST_POSTGRES", "")
	if err := os.WriteFile("config.json", []byte(`{"otel":{"serviceName":"test-api","headers":"X-Collector-Key=secret-collector=="}}`), 0600); err != nil {
		t.Fatal(err)
	}
	exported := make(chan string, 4)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		payload, err := io.ReadAll(r.Body)
		if err != nil {
			t.Error(err)
		}
		if bytes.Contains(payload, []byte("secret-")) || !bytes.Contains(payload, []byte("test-api")) || !bytes.Contains(payload, []byte("http.response.status_code")) {
			t.Error("unexpected telemetry payload attributes")
		}
		if r.Header.Get("X-Collector-Key") != "secret-collector==" {
			t.Error("missing collector credential")
		}
		w.Header().Set("Content-Type", "application/x-protobuf")
		exported <- r.URL.Path
	}))
	defer server.Close()
	t.Setenv("OTEL_EXPORTER_OTLP_ENDPOINT", server.URL+"/base///")
	t.Setenv("OTEL_EXPORTER_OTLP_HEADERS", "")
	t.Setenv("OTEL_SERVICE_NAME", "")
	wrap, shutdown, err := Setup(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest("GET", "http://secret-host/secret-path?token=secret-query", strings.NewReader("secret-body"))
	req.Header.Set("Authorization", "Bearer secret-auth")
	req.Header.Set("Cookie", "a=secret-cookie")
	req.Header.Set("User-Agent", "secret-agent")
	req.Header.Set("baggage", "a=secret-baggage")
	req.Header.Set("tracestate", "a=secret-state")
	req.Header.Set("traceparent", "00-11223344556677889900aabbccddeeff-1122334455667788-01")
	w := httptest.NewRecorder()
	wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sc := trace.SpanContextFromContext(r.Context())
		if sc.TraceID().String() != "11223344556677889900aabbccddeeff" {
			t.Error("lost incoming trace")
		}
		w.Header().Set("Set-Cookie", "secret-response")
		w.WriteHeader(http.StatusForbidden)
	})).ServeHTTP(w, req)
	if w.Code != http.StatusForbidden {
		t.Fatal(w.Code)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if err := shutdown(ctx); err != nil {
		t.Fatal(err)
	}
	close(exported)
	seen := map[string]bool{}
	for path := range exported {
		seen[path] = true
	}
	if !seen["/base/v1/traces"] || !seen["/base/v1/metrics"] {
		t.Fatalf("exported %v", seen)
	}
}

func TestDisabled(t *testing.T) {
	t.Chdir(t.TempDir())
	t.Setenv("TEST_POSTGRES", "")
	t.Setenv("OTEL_ENABLED", "")
	t.Setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "")
	for _, settings := range []string{`{}`, `{"otel":{"enabled":true,"traces":false,"metrics":false}}`} {
		if err := os.WriteFile("config.json", []byte(settings), 0600); err != nil {
			t.Fatal(err)
		}
		wrap, shutdown, err := Setup(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		mux := http.NewServeMux()
		if wrap(mux) != mux {
			t.Error("expected pass-through middleware")
		}
		if err := shutdown(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
}
