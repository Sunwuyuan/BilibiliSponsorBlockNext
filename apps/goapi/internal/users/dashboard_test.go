package users

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"bsb/goapi/internal/cache"
	"github.com/redis/go-redis/v9"
)

func TestDashboards(t *testing.T) {
	t.Run("SQLite", func(t *testing.T) { testDashboards(t, "sqlite3", ":memory:") })
	t.Run("Postgres", func(t *testing.T) {
		dsn := os.Getenv("GOAPI_DASHBOARD_TEST_POSTGRES")
		if dsn == "" {
			t.Skip("set GOAPI_DASHBOARD_TEST_POSTGRES to an empty test database")
		}
		testDashboards(t, "postgres", dsn)
	})
}
func testDashboards(t *testing.T, driver, dsn string) {
	db, err := sql.Open(driver, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	a := api{postgres: driver == "postgres"}
	exec := func(query string, args ...any) {
		t.Helper()
		if a.postgres && strings.HasPrefix(query, "CREATE TEMP TABLE") {
			query = strings.NewReplacer("INTEGER", "NUMERIC", "BIGINT", "NUMERIC").Replace(query)
		}
		if _, err := db.Exec(a.bind(query), args...); err != nil {
			t.Fatal(err)
		}
	}
	daily := `privateDB."segment_daily_stats"`
	if a.postgres {
		exec(`CREATE SCHEMA private`)
		defer exec(`DROP SCHEMA private`)
		daily = `private."segment_daily_stats"`
	} else {
		exec(`ATTACH DATABASE ':memory:' AS privateDB`)
	}
	exec(`CREATE TABLE ` + daily + ` (stat_date DATE,service TEXT,segment_uuid TEXT,contributor_public_id TEXT,category TEXT,action_type TEXT,skip_count BIGINT,saved_ms BIGINT)`)
	defer exec(`DROP TABLE ` + daily)
	exec(`CREATE TEMP TABLE "sponsorTimes" ("UUID" TEXT,"userID" TEXT,"videoID" TEXT,cid TEXT,"startTime" REAL,"endTime" REAL,"timeSubmitted" BIGINT,category TEXT,"actionType" TEXT,service TEXT,hidden INTEGER,"shadowHidden" INTEGER,votes INTEGER,views INTEGER)`)
	exec(`CREATE TEMP TABLE "videoInfo" ("videoID" TEXT,cid TEXT,title TEXT,part INTEGER)`)
	exec(`CREATE TEMP TABLE "archivedSponsorTimes" ("UUID" TEXT,"userID" TEXT,"shadowHidden" INTEGER)`)
	exec(`CREATE TEMP TABLE "userNames" ("userID" TEXT,"userName" TEXT)`)
	exec(`CREATE TEMP TABLE "shadowBannedUsers" ("userID" TEXT)`)
	now := time.Date(2026, 10, 30, 15, 59, 58, 500000000, time.UTC)
	user := strings.Repeat("a", 64)
	coverage := "2026-10-28T12:00:00Z"
	cfg := map[string]any{"contributionStats": map[string]any{"enabled": true, "collectionStartedAt": coverage}, "maxRewardTimePerSegmentInSeconds": 30}
	mux := http.NewServeMux()
	Register(mux, db, a.postgres, cfg)
	for _, path := range []string{"communityStats", "contributionStats"} {
		h, _ := mux.Handler(httptest.NewRequest("GET", "/api/"+path, nil))
		h.(*dashboard).now = func() time.Time { return now }
	}
	exec(`INSERT INTO "sponsorTimes" VALUES ('one',?,'video','2',0,60,?,'intro','skip','YouTube',0,0,1,4),('two',?,'other','1',0,5,?,'intro','skip','YouTube',0,0,0,1),('shadow',?,'video','2',0,1,?,'intro','skip','YouTube',0,1,3,9)`, user, now.UnixMilli()-1, user, midnight(now).UnixMilli()-1, user, now.UnixMilli())
	exec(`INSERT INTO "archivedSponsorTimes" VALUES ('arch',?,1)`, user)
	exec(`INSERT INTO "videoInfo" VALUES ('video','2','title',2)`)
	exec(`INSERT INTO "userNames" VALUES (?, '  Demo  ')`, user)
	for _, row := range []struct {
		id, owner, category string
		skips, saved        int
	}{{"one", user, "intro", 2, 10}, {"one", user, "sponsor", 3, 20}, {"two", user, "intro", 1, 200}, {"arch", user, "intro", 20, 1000}, {"gone", user, "intro", 4, 40}, {"shadow", user, "intro", 1, 20}, {"import", "PORT", "intro", 7, 70}} {
		exec(`INSERT INTO `+daily+` VALUES ('2026-10-30','YouTube',?,?,?,'skip',?,?)`, row.id, row.owner, row.category, row.skips, row.saved)
	}
	var handler http.Handler = mux
	get := func(path string, code int) record {
		t.Helper()
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest("GET", "/api/"+path, nil))
		if w.Code != code {
			t.Fatalf("%s returned %d %s", path, w.Code, w.Body)
		}
		if code != 200 && w.Header().Get("Cache-Control") != "no-store" {
			t.Fatal(w.Header())
		}
		if code == 200 && now.Second() == 58 && w.Header().Get("Cache-Control") != "public, max-age=1, s-maxage=1" {
			t.Fatal(w.Header())
		}
		var v record
		if err := json.Unmarshal(w.Body.Bytes(), &v); err != nil {
			t.Fatal(err)
		}
		return v
	}
	equal := func(got any, expected string) {
		t.Helper()
		var want any
		if err := json.Unmarshal([]byte(expected), &want); err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("got %#v, want %s", got, expected)
		}
	}
	contribution := "contributionStats?publicUserID=" + user
	calendar := get(contribution+"&fields=calendar", 200)
	if len(calendar) != 5 {
		t.Fatal(calendar)
	}
	equal(calendar["submissions"], `[{"date":"2026-10-29","count":1},{"date":"2026-10-30","count":1}]`)
	stats := get(contribution+"&year=2025", 200)
	equal(stats["submissions"], `[]`)
	equal(stats["lifetime"], `{"submissions":2,"skips":5,"savedMs":125000,"positiveSegments":1,"skipSegments":2,"usedSegments":2}`)
	equal(stats["todaySubmissions"], `1`)
	equal(stats["fullCollectionStart"], `"2026-10-29"`)
	impact := stats["impact"].([]any)
	if len(impact) != 90 {
		t.Fatal(len(impact))
	}
	equal(impact[89], `{"date":"2026-10-30","status":"partial","skips":10,"savedMs":270}`)
	equal(impact[86].(record)["skips"], `null`)
	equal(stats["categories"], `[{"date":"2026-10-30","category":"intro","skips":7,"savedMs":250},{"date":"2026-10-30","category":"sponsor","skips":3,"savedMs":20}]`)
	top := stats["topSegments"].(record)
	equal(top["bySkips"].([]any)[0].(record)["uuid"], `"one"`)
	equal(top["bySavedMs"].([]any)[0].(record)["uuid"], `"two"`)
	equal(stats["historicalTopSegments"].(record)["bySkips"].([]any)[0].(record)["savedMs"], `120000`)
	equal(stats["recentSubmissions"].([]any)[0].(record)["skips"], `0`)
	community := get("communityStats?publicUserID=ignored", 200)
	equal(community["totals"], `{"skips":17,"savedMs":340,"contributors":1}`)
	equal(community["topSaved"], `[{"userName":"Demo","publicUserID":"`+user+`","skips":6,"savedMs":230}]`)
	equal(community["topSubmissions"], `[{"userName":"Demo","publicUserID":"`+user+`","submissions":1,"videos":1}]`)
	first := community["topSegments"].([]any)[0].(record)
	equal(first["skips"], `5`)
	equal(first["part"], `2`)
	equal(first["title"], `"title"`)
	equal(community["topSegments"].([]any)[1].(record)["part"], `null`)
	for _, suffix := range []string{"&year=2019", "&year=2027", "&fields=bad", "&fields=calendar&fields=calendar", "&publicUserID=" + user} {
		get(contribution+suffix, 400)
	}
	get("contributionStats?publicUserID=PORT", 400)
	exec(`INSERT INTO "shadowBannedUsers" VALUES (?)`, user)
	equal(get(contribution, 200)["todaySubmissions"], `2`)
	if url := os.Getenv("GOAPI_DASHBOARD_TEST_REDIS"); url != "" {
		for _, compression := range []bool{false, true} {
			store, err := cache.New(map[string]any{"redis": map[string]any{"url": url, "enabled": true, "useCompression": compression}})
			if err != nil {
				t.Fatal(err)
			}
			handler = store.Wrap(mux)
			key := fmt.Sprintf("contributions.stats.v7.YouTube.%s.2026.%d.%d.calendar", user, now.Unix()/300, time.Date(2026, 10, 28, 12, 0, 0, 0, time.UTC).UnixMilli())
			ctx := context.Background()
			marker := []byte(`{"cached":true}`)
			if err := store.Set(ctx, key, marker, time.Minute); err != nil {
				t.Fatal(err)
			}
			equal(get(contribution+"&fields=calendar", 200)["cached"], `true`)
			get("communityStats", 200)
			raw, err := redis.ParseURL(url)
			if err != nil {
				t.Fatal(err)
			}
			client := redis.NewClient(raw)
			key = fmt.Sprintf("community.stats.v4.YouTube.%d.%d", now.Unix()/300, time.Date(2026, 10, 28, 12, 0, 0, 0, time.UTC).UnixMilli())
			if compression {
				key += ".c"
			}
			ttl, err := client.PTTL(ctx, key).Result()
			if err != nil || ttl <= 0 || ttl > time.Second {
				t.Fatalf("unexpected Redis TTL %v %v", ttl, err)
			}
			client.Close()
			store.Close()
		}
		handler = mux
	}
	now = now.Add(2 * time.Second)
	empty := get("communityStats", 200)
	equal(empty["today"], `"2026-10-31"`)
	equal(empty["totals"], `{"skips":0,"savedMs":0,"contributors":0}`)
	exec(`DROP TABLE "archivedSponsorTimes"`)
	get("communityStats", 503)
	get(contribution, 503)
	get(contribution+"&fields=calendar", 200)
}

func TestDashboardUnavailable(t *testing.T) {
	for _, cfg := range []map[string]any{nil, {"contributionStats": map[string]any{"enabled": true, "collectionStartedAt": "2026-02-30T12:00:00Z"}}, {"contributionStats": map[string]any{"enabled": true, "collectionStartedAt": "2999-01-01T00:00:00Z"}}, {"mode": "community-mirror", "contributionStats": map[string]any{"enabled": true, "collectionStartedAt": "2020-01-01T00:00:00Z"}}, {"readOnly": true, "contributionStats": map[string]any{"enabled": true, "collectionStartedAt": "2020-01-01T00:00:00Z"}}} {
		mux := http.NewServeMux()
		Register(mux, nil, false, cfg)
		for _, path := range []string{"contributionStats", "communityStats"} {
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, httptest.NewRequest("GET", "/api/"+path, nil))
			if w.Code != 503 || w.Header().Get("Cloudflare-CDN-Cache-Control") != "no-store" {
				t.Fatal(path, w)
			}
		}
	}
}

type waitingContext struct {
	context.Context
	waiting chan struct{}
	once    sync.Once
}

func (ctx *waitingContext) Done() <-chan struct{} {
	ctx.once.Do(func() { close(ctx.waiting) })
	return ctx.Context.Done()
}

func TestCoalescedDashboardReads(t *testing.T) {
	db, err := sql.Open("sqlite3", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(`CREATE TABLE "shadowBannedUsers" ("userID" TEXT); CREATE TABLE "sponsorTimes" ("userID" TEXT,votes INTEGER,"shadowHidden" INTEGER,"timeSubmitted" INTEGER)`); err != nil {
		t.Fatal(err)
	}
	conn, err := db.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	mux := http.NewServeMux()
	Register(mux, db, false, map[string]any{"contributionStats": map[string]any{"enabled": true, "collectionStartedAt": "2020-01-01T00:00:00Z"}})
	path := "/api/contributionStats?fields=calendar&publicUserID="
	h, _ := mux.Handler(httptest.NewRequest("GET", path+strings.Repeat("a", 64), nil))
	d := h.(*dashboard)
	d.now = func() time.Time { return time.Date(2026, 10, 30, 0, 0, 0, 0, time.UTC) }
	start := func(id string) <-chan *httptest.ResponseRecorder {
		t.Helper()
		ctx := &waitingContext{Context: context.Background(), waiting: make(chan struct{})}
		r := httptest.NewRequest("GET", path+strings.Repeat(id, 64), nil).WithContext(ctx)
		done := make(chan *httptest.ResponseRecorder, 1)
		go func() { w := httptest.NewRecorder(); mux.ServeHTTP(w, r); done <- w }()
		select {
		case <-ctx.waiting:
		case <-time.After(3 * time.Second):
			t.Fatal("request never joined pending snapshot")
		}
		return done
	}
	var waiting []<-chan *httptest.ResponseRecorder
	for _, id := range []string{"a", "a", "a", "b", "c", "d"} {
		waiting = append(waiting, start(id))
	}
	deadline := time.Now().Add(3 * time.Second)
	for db.Stats().WaitCount < 4 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if count := db.Stats().WaitCount; count != 4 {
		t.Fatalf("expected four database reads for four keys, got %d", count)
	}
	w := <-start("e")
	if w.Code != 503 || w.Header().Get("Retry-After") != "5" || w.Header().Get("Cache-Control") != "no-store" || !strings.Contains(w.Body.String(), "stats_temporarily_unavailable") {
		t.Fatal(w)
	}
	conn.Close()
	for _, done := range waiting {
		w := <-done
		if w.Code != 200 {
			t.Fatal(w.Body)
		}
	}
	if w := <-start("e"); w.Code != 200 {
		t.Fatal(w.Body)
	}
}
