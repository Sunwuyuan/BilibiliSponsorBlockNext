package limits

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"bsb/goapi/internal/identity"
	"bsb/goapi/internal/status/metrics"
	_ "github.com/mattn/go-sqlite3"
	"github.com/redis/go-redis/v9"
)

var downstream = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
	w.WriteHeader(201)
	if r.Body != nil {
		_, _ = io.Copy(w, r.Body)
	}
})

func serve(h http.Handler, method, path, ip string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, nil)
	req.Header.Set("X-Forwarded-For", ip)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	return w
}

func smallLimits() map[string]any {
	return map[string]any{"redisRateLimit": true, "rateLimit": map[string]any{"view": map[string]any{"max": 1, "windowMs": 60000, "statusCode": 200, "message": "OK"}, "vote": map[string]any{"max": 1, "windowMs": 60000, "statusCode": 200, "message": "OK"}}}
}

func TestIP(t *testing.T) {
	for _, tc := range []struct {
		forwarded, remote, want string
		test                    bool
	}{{" 10.0.0.2 ,other", "host:80", "10.0.0.2", false}, {",other", "[::1]:123", "::1", false}, {"", "", "0.0.0.0", false}, {"example", "host:80", "127.0.0.1", true}} {
		r := httptest.NewRequest("GET", "/", nil)
		r.RemoteAddr = tc.remote
		r.Header.Set("X-Forwarded-For", tc.forwarded)
		if ip := clientIP(r, tc.test); ip != tc.want {
			t.Errorf("got %q, want %q", ip, tc.want)
		}
	}
}

func TestMemoryRoutes(t *testing.T) {
	h := Wrap(downstream, nil, false, smallLimits())
	for _, c := range []struct {
		method, path, ip string
		status           int
	}{{"GET", "/api/voteOnSponsorTime", "a,b", 201}, {"GET", "/api/viewedVideoSponsorTime", "a", 201}, {"PATCH", "/api/viewedVideoSponsorTime", "a", 201}, {"POST", "/API/ViewedVideoSponsorTime/", "a", 200}, {"GET", "/api/viewedVideoSponsorTime", "b", 201}, {"GET", "/api/viewedVideoSponsorTime/extra", "a", 201}} {
		w := serve(h, c.method, c.path, c.ip)
		if w.Code != c.status || (w.Code == 200 && w.Body.String() != "OK") {
			t.Fatalf("%+v: %d %q", c, w.Code, w.Body)
		}
	}
}

func TestVIP(t *testing.T) {
	db, err := sql.Open("sqlite3", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Exec(`CREATE TABLE vipUsers (userID TEXT)`); err != nil {
		t.Fatal(err)
	}
	publicID := hash("private", 5000)
	if _, err = db.Exec(`INSERT INTO vipUsers VALUES (?)`, publicID); err != nil {
		t.Fatal(err)
	}
	h := Wrap(downstream, db, false, smallLimits())
	serve(h, "GET", "/api/voteOnSponsorTime", "")
	for _, c := range []struct {
		query, body, verified string
		status                int
	}{{"", "private", "", 201}, {"other", "private", "", 200}, {"private", "other", "", 201}, {publicID, "other", "", 200}, {"other", "other", publicID, 201}} {
		payload := fmt.Sprintf(`{"userID":%q}`, c.body)
		r := httptest.NewRequest("POST", "/api/voteOnSponsorTime?userID="+c.query, strings.NewReader(payload))
		r.Header.Set("Content-Type", "application/json")
		r = r.WithContext(identity.WithFederationUser(r.Context(), c.verified))
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != c.status || (w.Code == 201 && w.Body.String() != payload) {
			t.Fatalf("%+v: %d %q", c, w.Code, w.Body)
		}
	}
}

func TestStatisticsAndFederation(t *testing.T) {
	t.Setenv("BSB_FEDERATION_ORIGIN", "test")
	h := Wrap(downstream, nil, false, nil)
	for i := 0; i < 60; i++ {
		for _, path := range []string{"/api/communityStats", "/api/contributionStats", "/api/federation/admin/test"} {
			if w := serve(h, "GET", path, ""); w.Code != 201 {
				t.Fatal(path, w.Code)
			}
		}
	}
	for _, name := range []string{"community", "contribution"} {
		w := serve(h, "GET", "/api/"+name+"Stats", "")
		if w.Code != 429 || w.Body.String() != "Too many "+name+" statistics requests" || w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("Cloudflare-CDN-Cache-Control") != "no-store" || w.Header().Get("Retry-After") != "" {
			t.Fatal(w)
		}
		if w := serve(h, "HEAD", "/api/"+name+"Stats", ""); w.Code != 429 || w.Body.Len() != 0 {
			t.Fatal(w)
		}
	}
	for _, path := range []string{"/api/federation/auth", "/api/federation/announce/child", "/api/federation/link"} {
		if w := serve(h, "POST", path, ""); w.Code != 429 {
			t.Fatal(path, w.Code)
		}
	}
	if w := serve(h, "POST", "/api/federation/authors", ""); w.Code != 201 {
		t.Fatal(w)
	}
}

func TestUserCounter(t *testing.T) {
	calls := make(chan string, 4)
	counter := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls <- r.Method + " " + r.URL.Path + " " + r.URL.Query().Get("hashedIP")
	}))
	defer counter.Close()
	cfg := smallLimits()
	cfg["userCounterURL"] = counter.URL
	cfg["userCounterRatio"] = 1
	authenticate := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodDelete {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
	h := WrapWithAuthentication(downstream, nil, false, cfg, authenticate)
	for _, method := range []string{"OPTIONS", "GET", "POST", "DELETE"} {
		serve(h, method, "/api/viewedVideoSponsorTime", "::1,::2")
	}
	for i := 0; i < 3; i++ {
		select {
		case s := <-calls:
			if s != "POST /api/v1/addIP ::1" {
				t.Fatal(s)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("missing counter request")
		}
	}
	select {
	case <-calls:
		t.Fatal("counted OPTIONS")
	case <-time.After(50 * time.Millisecond):
	}
}

func TestStoreErrors(t *testing.T) {
	cfg := smallLimits()
	cfg["redis"] = map[string]any{"enabled": true, "url": "invalid"}
	h := Wrap(downstream, nil, false, cfg)
	if w := serve(h, "GET", "/api/communityStats", ""); w.Code != 201 || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatal(w)
	}
	if w := serve(h, "GET", "/api/viewedVideoSponsorTime", ""); w.Code != 500 {
		t.Fatal(w)
	}
}

func TestAuthenticatedCIDPost(t *testing.T) {
	h := AuthenticatedCIDPost(downstream, nil)
	for i := 0; i < 20; i++ {
		if w := serve(h, "POST", "/api/cidReplacement", "a"); w.Code != 201 {
			t.Fatal(w)
		}
	}
	if w := serve(h, "POST", "/api/cidReplacement", "a"); w.Code != 429 || w.Body.String() != "Too many CID reports, please retry later" {
		t.Fatal(w)
	}
	if w := serve(h, "POST", "/api/cidReplacement", "b"); w.Code != 201 {
		t.Fatal(w)
	}
}

func TestMemoryConcurrencyAndExpiry(t *testing.T) {
	inc := memoryCounter()
	var wg sync.WaitGroup
	counts := make(chan int64, 100)
	for i := 0; i < 100; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); n, _ := inc(context.Background(), "key", time.Hour); counts <- n }()
	}
	wg.Wait()
	close(counts)
	seen := map[int64]bool{}
	for n := range counts {
		seen[n] = true
	}
	if len(seen) != 100 || !seen[100] {
		t.Fatal(seen)
	}
	inc(context.Background(), "short", time.Nanosecond)
	time.Sleep(time.Millisecond)
	if n, _ := inc(context.Background(), "short", time.Hour); n != 1 {
		t.Fatal(n)
	}
}

func TestSharedRedis(t *testing.T) {
	raw := os.Getenv("LIMITS_TEST_REDIS_URL")
	if raw == "" {
		t.Skip("requires test Redis URL")
	}
	opts, err := redis.ParseURL(raw)
	if err != nil {
		t.Fatal(err)
	}
	client := metrics.ObserveRedis(redis.NewClient(opts))
	defer client.Close()
	ctx := context.Background()
	ip := fmt.Sprintf("test-%d", time.Now().UnixNano())
	key := "rl:" + hash(ip, 1)
	defer client.Del(ctx, key)
	cfg := smallLimits()
	cfg["redis"] = map[string]any{"enabled": true, "url": raw}
	first := Wrap(downstream, nil, false, cfg)
	second := Wrap(downstream, nil, false, cfg)
	t.Cleanup(func() { _ = first.(io.Closer).Close() })
	defer second.(io.Closer).Close()
	if w := serve(first, "GET", "/api/voteOnSponsorTime", ip); w.Code != 201 {
		t.Fatal(w)
	}
	if err := client.PExpire(ctx, key, 30*time.Second).Err(); err != nil {
		t.Fatal(err)
	}
	if w := serve(second, "POST", "/api/viewedVideoSponsorTime", ip); w.Code != 200 || w.Body.String() != "OK" {
		t.Fatal(w)
	}
	ttl, err := client.PTTL(ctx, key).Result()
	if err != nil || ttl <= 0 || ttl > 30*time.Second {
		t.Fatalf("ttl %v: %v", ttl, err)
	}
	if n, err := client.Get(ctx, key).Int(); err != nil || n != 2 {
		t.Fatalf("counter %d: %v", n, err)
	}
	if err := client.Persist(ctx, key).Err(); err != nil {
		t.Fatal(err)
	}
	if w := serve(second, "POST", "/api/viewedVideoSponsorTime", ip); w.Code != 201 {
		t.Fatal(w)
	}

	// Main lends both route wrappers the same observed cache client. Closing a
	// standalone wrapper must never close that borrowed pool.
	if err := first.(io.Closer).Close(); err != nil {
		t.Fatal(err)
	}
	standalone := first.(closableHandler).Closer.(*redisCounter)
	if _, err := standalone.increment(ctx, key, time.Minute); !errors.Is(err, redis.ErrClosed) {
		t.Fatalf("standalone client after shutdown: %v", err)
	}
	ctx = metrics.WithRedis(ctx, client)
	for _, h := range []http.Handler{Wrap(downstream, nil, false, cfg), AuthenticatedCIDPost(downstream, cfg)} {
		r := httptest.NewRequestWithContext(ctx, "POST", "/api/viewedVideoSponsorTime", nil)
		r.Header.Set("X-Forwarded-For", ip)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != 200 && w.Code != 201 {
			t.Fatalf("borrowed client returned %d", w.Code)
		}
		s := h.(closableHandler).Closer.(*redisCounter)
		if s.fallback != nil {
			t.Fatal("allocated a standalone client with a borrowed client available")
		}
		if err := h.(io.Closer).Close(); err != nil {
			t.Fatal(err)
		}
		if err := client.Ping(ctx).Err(); err != nil {
			t.Fatal(err)
		}
		if _, err := s.increment(context.Background(), key, time.Minute); !errors.Is(err, redis.ErrClosed) {
			t.Fatalf("standalone store after close: %v", err)
		}
	}
	client.Del(ctx, "rl:cidReplacement:"+hash(ip, 1))
}
