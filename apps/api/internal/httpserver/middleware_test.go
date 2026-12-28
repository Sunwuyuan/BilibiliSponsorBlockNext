package httpserver

import (
	"bytes"
	"compress/gzip"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestMirrorDoesNotDispatchSideEffects(t *testing.T) {
	for _, role := range []string{"mirror", "community-mirror"} {
		options := Options{Mode: role, MirrorCollector: true}
		for _, tc := range []struct {
			method, path string
			allowed      bool
		}{
			{"GET", "/api/skipSegments", true}, {"OPTIONS", "/api/skipSegments", true},
			{"POST", "/api/skipSegments", false}, {"HEAD", "/api/voteOnSponsorTime/", false},
			{"GET", "/api/viewedVideoSponsorTime", false}, {"POST", "/api/mirror/report", true},
			{"POST", "/api/federation/announce", false},
		} {
			called := false
			h := Middleware(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { called = true }), options)
			request := httptest.NewRequest(tc.method, tc.path, nil)
			request.Header.Set("X-Request-ID", "request-123")
			w := httptest.NewRecorder()
			h.ServeHTTP(w, request)
			if called != tc.allowed || !called && w.Code != 405 {
				t.Fatalf("%s %s %s dispatched=%v status=%d", role, tc.method, tc.path, called, w.Code)
			}
			if w.Header().Get("X-BSB-Service-Role") != role || w.Header().Get("X-Request-ID") != "request-123" {
				t.Fatal(w.Header())
			}
		}
	}
}

func TestSignedJSONBody(t *testing.T) {
	const raw = "{\n  \"sequence\": 17\n}"
	var compressed bytes.Buffer
	gz := gzip.NewWriter(&compressed)
	_, _ = io.WriteString(gz, raw)
	_ = gz.Close()
	r := httptest.NewRequest("POST", "/api/mirror/report", &compressed)
	r.Header.Set("Content-Encoding", "gzip")
	r.Header.Set("Content-Type", "application/json")
	h := JSONBody(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		b, err := io.ReadAll(r.Body)
		if err != nil || string(b) != raw {
			t.Fatalf("body %q, error %v", b, err)
		}
	}))
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 200 {
		t.Fatal(w.Code)
	}
}

func TestPanicBeforeResponse(t *testing.T) {
	h := Middleware(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { panic("internal detail") }), Options{})
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/ready", nil))
	if w.Code != 500 || w.Body.String() != "Internal Server Error" || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatal(w.Result(), w.Body)
	}
}

func TestJSONRejection(t *testing.T) {
	for _, tc := range []struct {
		body string
		code int
	}{{"null", 400}, {"{", 400}, {strings.Repeat("x", 102401), 413}} {
		r := httptest.NewRequest("POST", "/api/skipSegments", strings.NewReader(tc.body))
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		JSONBody(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Fatal("invalid body dispatched") })).ServeHTTP(w, r)
		if w.Code != tc.code {
			t.Fatal(w.Code)
		}
	}
}

func TestNormalizePreservesOriginalSignedTarget(t *testing.T) {
	const original = "/API/featureFLAG/MyFlag/?case=A"
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/featureFlag/{name}", func(w http.ResponseWriter, r *http.Request) {
		if r.PathValue("name") != "MyFlag" || r.RequestURI != original {
			t.Fatalf("lost request target: %s, %s", r.PathValue("name"), r.RequestURI)
		}
		w.WriteHeader(204)
	})
	h := NormalizeRoute(Router(mux), mux)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("GET", original, nil))
	if w.Code != 204 {
		t.Fatal(w.Code)
	}
	w = httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("OPTIONS", original, nil))
	if w.Code != 200 || w.Header().Get("Allow") != "GET,HEAD" {
		t.Fatal(w.Result())
	}
}
