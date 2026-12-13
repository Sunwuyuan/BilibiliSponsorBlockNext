package status

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"testing"
	"time"

	"bsb/goapi/internal/cache"
	"bsb/goapi/internal/status/metrics"
	"github.com/redis/go-redis/v9"
)

func request(mux *http.ServeMux, path string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
	return w
}

func TestHTTPConnectionCount(t *testing.T) {
	mux := http.NewServeMux()
	Register(mux, nil, nil, false, object{})
	server := httptest.NewUnstartedServer(mux)
	server.Config.ConnState = ConnState
	server.Start()
	defer server.Close()
	response, err := server.Client().Get(server.URL + "/api/status/connections")
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	var count int
	if err := json.NewDecoder(response.Body).Decode(&count); err != nil || count != 1 {
		t.Fatalf("connections=%d err=%v", count, err)
	}
}
func TestMirrorStatusAndUnavailableDependencies(t *testing.T) {
	mux := http.NewServeMux()
	Register(mux, nil, nil, false, object{"mode": "community-mirror"})
	for path, want := range map[string]int{"/api/status": 200, "/api/status/hostname": 404, "/api/ready": 500, "/api/ota": 503, "/api/capabilities": 200} {
		r := request(mux, path)
		if r.Code != want {
			t.Fatalf("%s: %d", path, r.Code)
		}
	}
	var status object
	if err := json.Unmarshal(request(mux, "/api/status").Body.Bytes(), &status); err != nil {
		t.Fatal(err)
	}
	if status["db"] != float64(-1) || status["role"] != "community-mirror" || status["redisStats"] != nil {
		t.Fatal(status)
	}
	var caps object
	r := request(mux, "/api/capabilities")
	if err := json.Unmarshal(r.Body.Bytes(), &caps); err != nil {
		t.Fatal(err)
	}
	if r.Header().Get("Cache-Control") != "no-store" || caps["readOnly"] != true || caps["writePolicy"] != "upstream-only" || section(caps, "heartbeat")["stale"] != nil {
		t.Fatal(caps)
	}
}

func TestBundledOTA(t *testing.T) {
	mux := http.NewServeMux()
	Register(mux, nil, nil, false, object{"ota": object{"enabled": true, "bundled": true}})
	r := request(mux, "/api/ota")
	var payload object
	if err := json.Unmarshal(r.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	configs := section(payload, "configs")
	if r.Code != 200 || r.Header().Get("Cache-Control") != "public, max-age=300" || section(configs, "sponsorRegex")["data"] == nil || section(configs, "servers")["data"] == nil {
		t.Fatal(r)
	}
}

func TestOTACacheRetainsSnapshotOnRefreshFailure(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	cache := otaCache{body: []byte("snapshot"), download: func() ([]byte, error) { close(started); <-release; return nil, invalidOTA }}
	if body := cache.get(context.Background()); string(body) != "snapshot" {
		t.Fatal(string(body))
	}
	<-started
	cache.mu.Lock()
	done := cache.refresh
	cache.mu.Unlock()
	close(release)
	<-done
	if string(cache.get(context.Background())) != "snapshot" || time.Until(cache.next) < 14*time.Minute {
		t.Fatal("lost snapshot or failed to back off")
	}
}

func TestRedisIntegration(t *testing.T) {
	raw := os.Getenv("STATUS_TEST_REDIS_URL")
	if raw == "" {
		t.Skip("requires isolated STATUS_TEST_REDIS_URL")
	}
	cfg := object{"redis": object{"enabled": true, "url": raw, "clientCacheSize": 1024}}
	store, err := cache.New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	if _, err := store.Get(t.Context(), "status-test.uncached"); !errors.Is(err, redis.Nil) {
		t.Fatalf("uncached get: %v", err)
	}
	var client *redis.Client
	mux := http.NewServeMux()
	Register(mux, nil, nil, false, cfg)
	handler := store.Wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		borrowed := metrics.RedisClient(r.Context())
		if borrowed == nil || (client != nil && borrowed != client) {
			t.Fatal("cache middleware did not share its Redis client")
		}
		client = borrowed
		mux.ServeHTTP(w, r)
	}))
	for range 2 {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest("GET", "/api/status/redisStats", nil))
		var payload object
		if err := json.Unmarshal(w.Body.Bytes(), &payload); err != nil || section(payload, "pool")["total"] == nil || payload["memoryCacheTotalHits"] != float64(0) || payload["memoryCacheHits"] != nil {
			t.Fatal(w.Body.String(), err)
		}
	}
	ctx := metrics.WithRedis(context.Background(), client)
	if _, err := redisProbe(ctx, false); err != nil {
		t.Fatal(err)
	}
	first, err := redisProbe(ctx, true)
	if err != nil {
		t.Fatal(err)
	}
	second, err := redisProbe(ctx, true)
	if err != nil || second != first+1 {
		t.Fatalf("first=%d second=%d err=%v", first, second, err)
	}
	ttl, err := client.TTL(ctx, "statusRequest").Result()
	if err != nil || ttl <= 0 || ttl > time.Minute {
		t.Fatalf("ttl=%v err=%v", ttl, err)
	}
	if stats := metrics.RedisSnapshot(); stats.ReadMS <= 0 || stats.WriteMS <= 0 || stats.Active != 0 || stats.Writes != 0 {
		t.Fatal(stats)
	}
	if dsn := os.Getenv("STATUS_TEST_POSTGRES_DSN"); dsn != "" {
		db, err := metrics.OpenPostgres(dsn)
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		section(cfg, "redis")["maxConnections"] = 1
		readyMux := http.NewServeMux()
		Register(readyMux, db, db, true, cfg)
		ready := store.Wrap(readyMux)
		check := func() int {
			w := httptest.NewRecorder()
			ready.ServeHTTP(w, httptest.NewRequest("GET", "/api/ready", nil))
			return w.Code
		}
		if code := check(); code != 200 {
			t.Fatalf("idle readiness = %d", code)
		}
		key := "status-test.blocking." + strconv.FormatInt(time.Now().UnixNano(), 10)
		finished := make(chan error, 1)
		go func() { finished <- client.BLPop(ctx, 5*time.Second, key).Err() }()
		deadline := time.Now().Add(time.Second)
		for metrics.RedisSnapshot().Active == 0 && time.Now().Before(deadline) {
			time.Sleep(time.Millisecond)
		}
		code := check()
		if err := client.RPush(ctx, key, "done").Err(); err != nil {
			t.Fatal(err)
		}
		if err := <-finished; err != nil {
			t.Fatal(err)
		}
		if code != 500 || check() != 200 {
			t.Fatalf("readiness during Redis load = %d", code)
		}
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := redisProbe(ctx, false); !errors.Is(err, redis.ErrClosed) {
		t.Fatalf("probe after cache shutdown: %v", err)
	}
}
