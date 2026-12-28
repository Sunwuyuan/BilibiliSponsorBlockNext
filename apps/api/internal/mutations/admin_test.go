package mutations

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"bsb/goapi/internal/cache"
	"bsb/goapi/internal/status/metrics"
	"github.com/redis/go-redis/v9"
)

func TestSegmentAdministration(t *testing.T) {
	db, mux := setup(t)
	_, err := db.Exec(`CREATE TABLE "sponsorTimes" ("videoID" TEXT,"hashedVideoID" TEXT, service TEXT, cid TEXT,"userID" TEXT, category TEXT,"shadowHidden" INTEGER,hidden INTEGER,votes INTEGER,"startTime" REAL,"endTime" REAL);
 CREATE TABLE "lockCategories" ("videoID" TEXT, service TEXT, category TEXT);
 INSERT INTO "sponsorTimes" VALUES ('video','abcd','YouTube','1','target','sponsor',0,0,0,2,3),('video','abcd','YouTube','2','target','intro',0,0,0,3,9);
 INSERT INTO "lockCategories" VALUES ('video','YouTube','intro');`)
	if err != nil {
		t.Fatal(err)
	}
	post(t, mux, "/api/clearCache?userID=vip&videoID=video", "", 403)
	post(t, mux, "/api/clearCache?videoID=video", "", 400)
	post(t, mux, "/api/addUserAsVIP?adminUserID=test&userID="+publicID("vip")+"&enabled=true", "", 200)
	post(t, mux, "/api/clearCache?userID=vip&videoID=video", "", 200)
	check := func(query string, want int) {
		t.Helper()
		var got int
		if err := db.QueryRow(query).Scan(&got); err != nil || got != want {
			t.Fatalf("%s got %d, want %d err %v", query, got, want, err)
		}
	}
	const ban = "/api/shadowBanUser?userID=target&adminUserID=vip&category=sponsor&category=intro"
	post(t, mux, ban+"&type=2", "", 200)
	check(`SELECT "shadowHidden" FROM "sponsorTimes" WHERE cid='1'`, 2)
	check(`SELECT "shadowHidden" FROM "sponsorTimes" WHERE cid='2'`, 0)
	post(t, mux, ban+"&unHideOldSubmissions=false", "", 409)
	post(t, mux, ban+"&enabled=false", "", 200)
	post(t, mux, ban+"&enabled=false", "", 400)
	check(`SELECT COUNT(*) FROM "shadowBannedUsers"`, 0)
	check(`SELECT "shadowHidden" FROM "sponsorTimes" WHERE cid='1'`, 0)
	const shift = "/api/segmentShift"
	post(t, mux, shift, `{"userID":"vip","videoID":"video","startTime":1,"endTime":4}`, 400)
	post(t, mux, shift, `{"userID":"vip","videoID":"video","startTime":"1e0","endTime":4,"cid":"2"}`, 400)
	post(t, mux, shift, `{"userID":"vip","videoID":"video","startTime":"1","endTime":"4","cid":"1"}`, 200)
	check(`SELECT votes FROM "sponsorTimes" WHERE cid='1'`, -2)
	check(`SELECT "startTime" FROM "sponsorTimes" WHERE cid='1'`, 2)
	post(t, mux, shift, `{"userID":"vip","videoID":"video","startTime":1,"endTime":4,"cid":"2"}`, 200)
	check(`SELECT "startTime" FROM "sponsorTimes" WHERE cid='2'`, 1)
	check(`SELECT "endTime" FROM "sponsorTimes" WHERE cid='2'`, 6)
	post(t, mux, "/api/purgeAllSegments", `{"userID":"wrong","videoID":"video"}`, 403)
	post(t, mux, "/api/purgeAllSegments", `{"userID":"vip","videoID":"video","service":"other"}`, 400)
	post(t, mux, "/api/purgeAllSegments", `{"userID":"vip","videoID":"video"}`, 200)
	check(`SELECT COUNT(*) FROM "sponsorTimes" WHERE hidden=1`, 2)
}

func TestFeatureFlag(t *testing.T) {
	for _, tc := range []struct {
		cfg  map[string]any
		name string
		code int
		body string
	}{{nil, "deArrowPaywall", 200, "{}"}, {map[string]any{"deArrowPaywall": true}, "deArrowPaywall", 200, `{"enabled":true}`}, {nil, "unknown", 404, ""}} {
		mux := http.NewServeMux()
		Register(mux, nil, nil, false, tc.cfg)
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, httptest.NewRequest("GET", "/api/featureFlag/"+tc.name, nil))
		if w.Code != tc.code || strings.TrimSpace(w.Body.String()) != tc.body {
			t.Fatalf("got %d %q", w.Code, w.Body.String())
		}
	}
}

func TestTempVIPAndUsernameRedis(t *testing.T) {
	// With a dedicated Redis URL this also verifies compressed cached details, grants and TTLs.
	db, _ := setup(t)
	if _, err := db.Exec(`CREATE TABLE privateDB."tempVipLog" ("issuerUserID" TEXT,"targetUserID" TEXT,enabled INTEGER,"updatedAt" INTEGER)`); err != nil {
		t.Fatal(err)
	}
	requests := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests++
		if r.URL.Query().Get("bvid") != "vid" {
			t.Error("missing video ID")
		}
		w.Write([]byte(`{"code":0,"data":{"owner":{"mid":123,"name":"author"},"pages":[],"pubdate":1}}`))
	}))
	defer server.Close()
	cfg := map[string]any{"adminUserID": testAdmin, "bilibiliApiURL": server.URL}
	ctx := context.Background()
	var client *redis.Client
	if addr := os.Getenv("MUTATIONS_TEST_REDIS_URL"); addr != "" {
		cfg["redis"] = map[string]any{"enabled": true, "url": addr, "useCompression": true}
		opts, err := redis.ParseURL(addr)
		if err != nil {
			t.Fatal(err)
		}
		client = metrics.ObserveRedis(redis.NewClient(opts))
	}
	if client != nil {
		keys := []string{"vip.temp.target", "video.detail.v2.videoID.vid.c", "user.v1.target.feature.1.c", "lock.setUsername:" + publicID("redis-user")}
		defer client.Close()
		if err := client.Del(ctx, keys...).Err(); err != nil {
			t.Fatal(err)
		}
		defer client.Del(ctx, keys...)
	}
	mux := http.NewServeMux()
	Register(mux, db, nil, false, cfg)
	post(t, mux, "/api/addUserAsVIP?userID="+publicID("vip")+"&adminUserID=test&enabled=true", "", 200)
	const route = "/api/addUserAsTempVIP?adminUserID=vip&userID=target"
	post(t, mux, route+"&enabled=true", "", 400)
	post(t, mux, "/api/addUserAsTempVIP?adminUserID=test&userID=target", "", 403)
	post(t, mux, "/api/addUserAsTempVIP?adminUserID=vip&userID="+publicID("vip"), "", 409)
	resp := post(t, mux, route+"&enabled=true&channelVideoID=vid", "", 200)
	if resp != "Temp VIP added on channel author" || requests != 1 {
		t.Fatalf("got %q, requests %d", resp, requests)
	}
	if client != nil {
		value, err := client.Get(ctx, "vip.temp.target").Result()
		if err != nil || value != "123" {
			t.Fatal("grant", value, err)
		}
		ttl, err := client.TTL(ctx, "vip.temp.target").Result()
		if err != nil || ttl < 23*time.Hour || ttl > 24*time.Hour {
			t.Fatal("grant TTL", ttl, err)
		}
		post(t, mux, route+"&enabled=true&channelVideoID=vid", "", 200)
		if requests != 1 {
			t.Fatal("cached channel lookup missed")
		}
		post(t, mux, "/api/setUsername?userID=redis-user&username=first", "", 200)
		post(t, mux, "/api/setUsername?userID=redis-user&username=second", "", 429)
		store, err := cache.New(cfg)
		if err != nil {
			t.Fatal(err)
		}
		defer store.Close()
		const key = "user.v1.target.feature.1"
		if err = store.Set(ctx, key, []byte(`true`), time.Minute); err != nil {
			t.Fatal(err)
		}
		post(t, mux, "/api/feature", `{"userID":"target","adminUserID":"vip","feature":1}`, 200)
		if n := client.Exists(ctx, key+".c").Val(); n != 0 {
			t.Fatal("stale feature key")
		}
		segmentKeys := []string{cache.SegmentsKey("test-video", "YouTube"), store.GroupsKey("test-video", "42", "YouTube"), store.LabelsKey("test-video", "YouTube")}
		for _, k := range segmentKeys {
			if err = store.Set(ctx, k, []byte(`[]`), time.Minute); err != nil {
				t.Fatal(err)
			}
		}
		post(t, mux, "/api/clearCache?userID=vip&videoID=test-video", "", 200)
		for _, k := range segmentKeys {
			if client.Exists(ctx, k+".c").Val() != 0 {
				t.Fatalf("stale %s", k)
			}
		}
	}
	post(t, mux, route, "", 200)
	if client != nil && client.Exists(ctx, "vip.temp.target").Val() != 0 {
		t.Error("stale grant")
	}
	var logged int
	if err := db.QueryRow(`SELECT COUNT(*) FROM privateDB."tempVipLog" WHERE enabled=0 AND "issuerUserID"=? AND "targetUserID"='target'`, publicID("vip")).Scan(&logged); err != nil || logged != 1 {
		t.Fatalf("revoke audit %d err %v", logged, err)
	}
}
