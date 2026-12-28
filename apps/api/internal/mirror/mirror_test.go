package mirror

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/x509"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"bsb/goapi/internal/httpserver"
	"bsb/goapi/internal/status/metrics"
	_ "github.com/lib/pq"
	_ "github.com/mattn/go-sqlite3"
)

type fixture struct {
	mux *http.ServeMux
	db  *sql.DB
	cfg object
	key ed25519.PrivateKey
	id  string
}

func setup(t *testing.T) *fixture {
	t.Helper()
	driver, source := "sqlite3", ":memory:"
	if pg := os.Getenv("MIRROR_TEST_POSTGRES_URL"); pg != "" {
		driver, source = "postgres", pg
	}
	db, err := sql.Open(driver, source)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	db.SetMaxOpenConns(1)
	pub, key, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	id := fmt.Sprintf("mirror-test.%d", time.Now().UnixNano())
	_, err = db.Exec(`CREATE TEMP TABLE mirrors ("mirrorId" text PRIMARY KEY,url text,"publicKey" text,enabled int,"displayOrder" int);CREATE TEMP TABLE config (key text PRIMARY KEY,value text)`)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(`INSERT INTO mirrors VALUES ($1, 'https://example.org', $2, 1, 1)`, id, base64.StdEncoding.EncodeToString(der))
	if err != nil {
		t.Fatal(err)
	}
	cfg := object{"mode": "mirror", "mirrorStatus": object{"collector": object{"enabled": true, "rateLimitPerMinute": 1}}, "redis": object{"enabled": true, "url": "redis://127.0.0.1:1"}}
	mux := http.NewServeMux()
	Register(mux, db, driver == "postgres", cfg)
	return &fixture{mux, db, cfg, key, id}
}
func (f *fixture) raw(t *testing.T, stamp int64) []byte {
	t.Helper()
	r := reporter{service: newService(f.db, false, f.cfg), private: f.db}
	report := r.build(t.Context(), stamp)
	report["private"] = true
	raw, err := json.MarshalIndent(report, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	return raw
}
func (f *fixture) request(raw []byte, stamp, seq int64, tamper bool) *http.Request {
	signature := fmt.Sprintf("BSB-MIRROR-V1\n%s\n%d\n%d\n%x", f.id, stamp, seq, sha256.Sum256(raw))
	if tamper {
		raw = append(bytes.Clone(raw), ' ')
	}
	req := httptest.NewRequest("POST", "/api/mirror/report", bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Mirror-ID", f.id)
	req.Header.Set("X-Mirror-Timestamp", strconv.FormatInt(stamp, 10))
	req.Header.Set("X-Mirror-Sequence", strconv.FormatInt(seq, 10))
	req.Header.Set("X-Mirror-Signature", base64.StdEncoding.EncodeToString(ed25519.Sign(f.key, []byte(signature))))
	return req
}
func (f *fixture) post(raw []byte, stamp, seq int64, tamper bool) *httptest.ResponseRecorder {
	req := f.request(raw, stamp, seq, tamper)
	res := httptest.NewRecorder()
	f.mux.ServeHTTP(res, req)
	return res
}
func TestSignedBodyAndFailClosed(t *testing.T) {
	f := setup(t)
	stamp := time.Now().UnixMilli()
	raw := f.raw(t, stamp)
	if res := f.post(raw, stamp, 1, true); res.Code != 401 || !strings.Contains(res.Body.String(), "invalid_signature") {
		t.Fatal(res)
	}
	if res := f.post(raw, stamp, 1, false); res.Code != 503 {
		t.Fatal(res)
	}
	if res := f.post(raw, stamp-121000, 1, false); res.Code != 401 || !strings.Contains(res.Body.String(), "expired_report") {
		t.Fatal(res)
	}
	if res := f.post(bytes.Repeat([]byte(" "), 16385), stamp, 1, false); res.Code != 413 {
		t.Fatal(res)
	}
	var report object
	json.Unmarshal(raw, &report)
	delete(section(report, "data"), "stale")
	bad, _ := json.Marshal(report)
	if res := f.post(bad, stamp, 1, false); res.Code != 400 {
		t.Fatal(res)
	}
	report["data"].(object)["stale"] = nil
	report["traffic"] = object{"qps1m": 2, "windowStartedAt": stamp - 60000, "windowEndedAt": stamp, "windowSeconds": 60, "requestCount": 60}
	bad, _ = json.Marshal(report)
	if res := f.post(bad, stamp, 1, false); res.Code != 400 || !strings.Contains(res.Body.String(), "invalid_traffic_metrics") {
		t.Fatal(res)
	}
}

func TestRedisCollector(t *testing.T) {
	endpoint := os.Getenv("MIRROR_TEST_REDIS_URL")
	if endpoint == "" {
		t.Skip("requires MIRROR_TEST_REDIS_URL")
	}
	f := setup(t)
	section(f.cfg, "redis")["url"] = endpoint
	stamp := time.Now().UnixMilli()
	raw := f.raw(t, stamp)
	results := make(chan int, 8)
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() { defer wg.Done(); results <- f.post(raw, stamp, 7, false).Code }()
	}
	wg.Wait()
	close(results)
	counts := map[int]int{}
	for code := range results {
		counts[code]++
	}
	if counts[202] != 1 || counts[409] != 7 {
		t.Fatal(counts)
	}
	c, err := redisClient(section(f.cfg, "redis"))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	shared := metrics.WithRedis(t.Context(), c)
	section(f.cfg, "redis")["url"] = "invalid"
	compressed := new(bytes.Buffer)
	gz := gzip.NewWriter(compressed)
	gz.Write(raw)
	gz.Close()
	req := f.request(raw, stamp, 8, false)
	req.Header.Set("Content-Encoding", "gzip")
	req.Body = io.NopCloser(compressed)
	req.ContentLength = int64(compressed.Len())
	limited := httptest.NewRecorder()
	httpserver.JSONBody(f.mux).ServeHTTP(limited, req.WithContext(shared))
	if limited.Code != 429 {
		t.Fatal(limited)
	}
	replay := httptest.NewRecorder()
	f.mux.ServeHTTP(replay, f.request(raw, stamp, 8, false).WithContext(shared))
	if replay.Code != 409 {
		t.Fatal(replay)
	}
	for prefix, maxTTL := range map[string]int64{"mirror:report:": 180, "mirror:sequence:": 300} {
		ttl := c.TTL(t.Context(), prefix+f.id).Val()
		if ttl <= 0 || ttl > time.Duration(maxTTL)*time.Second {
			t.Fatal(prefix, ttl)
		}
	}
	res := httptest.NewRecorder()
	f.mux.ServeHTTP(res, httptest.NewRequestWithContext(shared, "GET", "/api/mirror/status", nil))
	if res.Code != 200 || !strings.Contains(res.Body.String(), `"online":true`) || strings.Contains(res.Body.String(), "private") || strings.Contains(res.Body.String(), "commit") {
		t.Fatal(res)
	}
	c.Set(t.Context(), "mirror:report:"+f.id, "{}", time.Minute)
	res = httptest.NewRecorder()
	f.mux.ServeHTTP(res, httptest.NewRequestWithContext(shared, "GET", "/api/mirror/status", nil))
	if res.Code != 200 || !strings.Contains(res.Body.String(), `"online":false`) {
		t.Fatal(res)
	}
}

func TestReporterLifecycleAndHeartbeat(t *testing.T) {
	f := setup(t)
	endpoint := os.Getenv("MIRROR_TEST_REDIS_URL")
	if endpoint != "" {
		u, err := url.Parse(endpoint)
		if err != nil {
			t.Fatal(err)
		}
		params := u.Query()
		params.Set("client_name", f.id)
		u.RawQuery = params.Encode()
		section(f.cfg, "redis")["url"] = u.String()
		// Cleanup runs after the reporter's cancellation and join.
		t.Cleanup(func() {
			c, err := redisClient(object{"url": endpoint})
			if err != nil {
				t.Fatal(err)
			}
			defer c.Close()
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			clients, err := c.ClientList(ctx).Result()
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(clients, " name="+f.id+" ") {
				t.Error("reporter Redis connection still open after shutdown")
			}
		})
	}
	if err := UpdateHeartbeat(t.Context(), f.db); err != nil {
		t.Fatal(err)
	}
	received := make(chan object, 1)
	collector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		sig, _ := base64.StdEncoding.DecodeString(r.Header.Get("X-Mirror-Signature"))
		ts := r.Header.Get("X-Mirror-Timestamp")
		seq := r.Header.Get("X-Mirror-Sequence")
		if !ed25519.Verify(f.key.Public().(ed25519.PublicKey), signatureInput(f.id, ts, seq, body), sig) {
			t.Error("invalid reporter signature")
		}
		var report object
		json.Unmarshal(body, &report)
		received <- report
		w.WriteHeader(202)
	}))
	defer collector.Close()
	der, _ := x509.MarshalPKCS8PrivateKey(f.key)
	section(f.cfg, "mirrorStatus")["reporter"] = object{"enabled": true, "privateKey": base64.StdEncoding.EncodeToString(der), "mirrorId": f.id, "collectors": []any{collector.URL + "/api/mirror/report"}}
	ctx, cancel := context.WithCancel(t.Context())
	wait := StartReporter(ctx, f.db, f.db, false, f.cfg)
	waitAgain := StartReporter(ctx, f.db, f.db, false, f.cfg)
	defer func() {
		cancel()
		wait()
		waitAgain()
		if len(received) != 0 {
			t.Error("duplicate initial report")
		}
	}()
	select {
	case report := <-received:
		if got := section(report, "dependencies")["redis"]; got != (endpoint != "") {
			t.Fatalf("reported Redis health %v", got)
		}
		stamp, _ := numeric(report["reportedAt"])
		if _, code := normalize(report, stamp); code != "" || section(report, "data")["stale"] != false || section(report, "dependencies")["postgres"] != true {
			t.Fatal(report, code)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("initial report missing")
	}
}

func TestTrafficWindowAndCounterReset(t *testing.T) {
	stamp := time.Now().UnixMilli()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, `{"moduleVersion":"1","loadMsec":1,"nowMsec":%d,"filterZones":{"bsb_api_total":{"api":{"requestCounter":65,"outBytes":7500000}}}}`, stamp)
	}))
	defer server.Close()
	cfg := object{"enabled": true, "url": server.URL}
	prev := &sample{requests: 5, loaded: 1, wall: float64(stamp - 60000), at: time.Now().Add(-time.Minute)}
	result := traffic(t.Context(), cfg, &prev)
	if result == nil || result["requestCount"] != float64(60) || result["outBytes"] != float64(7500000) {
		t.Fatal(result)
	}
	window, _ := numeric(result["windowSeconds"])
	if result["egressMbps1m"] != egress(7500000, window) {
		t.Fatal(result)
	}
	prev = &sample{requests: 70, loaded: 1, wall: float64(stamp - 60000), at: time.Now().Add(-time.Minute)}
	if got := traffic(t.Context(), cfg, &prev); got != nil || prev == nil {
		t.Fatalf("reset sample %v, next baseline %v", got, prev)
	}
}
