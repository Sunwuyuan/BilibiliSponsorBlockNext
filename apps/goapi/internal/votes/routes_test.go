package votes

import (
	"context"
	"database/sql"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"bsb/goapi/internal/cache"
	"bsb/goapi/internal/identity"
	"bsb/goapi/internal/status/metrics"
	"bsb/goapi/internal/storage"
)

type fixture struct {
	*testing.T
	db, private *sql.DB
	mux         http.Handler
	pg          bool
	store       *cache.Store
}

func setup(t *testing.T) *fixture {
	return setupConfig(t, nil)
}
func setupConfig(t *testing.T, extra object) *fixture {
	t.Helper()
	cfg := object{"db": ":memory:", "privateDB": ":memory:", "schemaFolder": "../../../api/databases", "minUserIDLength": 1, "globalSalt": "salt", "maxRewardTimePerSegmentInSeconds": 6, "categories": object{"intro": object{"enabled": true, "actions": []any{"skip"}}, "outro": object{"enabled": true, "actions": []any{"skip"}}}}
	if host := os.Getenv("VOTES_TEST_POSTGRES_HOST"); host != "" {
		cfg["postgres"] = object{"enabled": true, "host": host, "db": fmt.Sprintf("votes_test_%d", time.Now().UnixNano()), "user": "postgres"}
	}
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"code":0,"data":{"owner":{"mid":42},"pages":[{"cid":24,"duration":90}]}}`)
	}))
	t.Cleanup(api.Close)
	cfg["bilibiliApiURL"] = api.URL
	for k, v := range extra {
		cfg[k] = v
	}
	db, private, pg, err := storage.Open(t.Context(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close(); private.Close() })
	mux := http.NewServeMux()
	Register(mux, db, private, pg, cfg)
	store, err := cache.New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { store.Close() })
	f := &fixture{t, db, private, store.Wrap(mux), pg, store}
	f.exec(`INSERT INTO "sponsorTimes" ("videoID",cid,"startTime","endTime",votes,"UUID","userID","timeSubmitted",views,category,"shadowHidden","videoDuration") VALUES ('video','24',1,10,4,'target',$1,0,0,'intro',0,90)`, identity.Hash("owner", 5000))
	return f
}
func (f *fixture) exec(q string, args ...any) {
	f.Helper()
	if _, err := f.db.Exec(q, args...); err != nil {
		f.Fatal(err)
	}
}
func (f *fixture) check(db *sql.DB, q string, want int) {
	f.Helper()
	var got int
	if err := db.QueryRow(q).Scan(&got); err != nil || got != want {
		f.Fatalf("%s got %d want %d error %v", q, got, want, err)
	}
}
func (f *fixture) request(method, path, body, actor string, want int) string {
	f.Helper()
	r := httptest.NewRequest(method, "/api/"+path, strings.NewReader(body))
	if body != "" {
		r.Header.Set("Content-Type", "application/json")
	}
	if actor != "" {
		r = r.WithContext(identity.WithFederationUser(r.Context(), actor))
	}
	w := httptest.NewRecorder()
	f.mux.ServeHTTP(w, r)
	if w.Code != want {
		f.Fatalf("%s got %d %s want %d", path, w.Code, w.Body.String(), want)
	}
	return w.Body.String()
}

const target = `voteOnSponsorTime?UUID=target`

func TestOwnershipAndSignedLedger(t *testing.T) {
	f := setup(t)
	f.exec(`INSERT INTO "sponsorTimes" ("videoID","startTime","endTime",votes,"UUID","userID","timeSubmitted",views,category,"shadowHidden") VALUES ('other',1,2,0,'eligible',$1,0,0,'intro',0)`, identity.Hash("owner", 5000))
	f.request("GET", target+"&type=1&userID=owner", "", "", 200)
	f.check(f.private, `SELECT count(*) FROM votes`, 0)
	f.request("POST", target, `{"userID":"owner","type":0}`, "", 200)
	f.check(f.db, `SELECT votes FROM "sponsorTimes" WHERE "UUID"='target'`, -2)
	f.request("POST", target+"&type=20", "", identity.Hash("owner", 5000), 200)
	f.check(f.db, `SELECT votes FROM "sponsorTimes" WHERE "UUID"='target'`, 4)
	f.check(f.private, `SELECT count(*) FROM votes`, 1)
	f.request("POST", target+"&type=0&userID=owner", "", identity.Hash("owner", 5000), 401)
	f.request("POST", target, `{"type":1,"userID":"owner","locked":1}`, "", 400)
	f.check(f.db, `SELECT votes FROM "sponsorTimes" WHERE "UUID"='target'`, 4)
}
func TestModerationAndCategory(t *testing.T) {
	f := setup(t)
	f.exec(`INSERT INTO "vipUsers" ("userID") VALUES ($1)`, identity.Hash("vip", 5000))
	f.exec(`UPDATE "sponsorTimes" SET "videoDuration"=15,hidden=1,"shadowHidden"=1`)
	f.request("POST", target+"&type=1&userID=vip", "", "", 200)
	f.check(f.db, `SELECT count(*) FROM "sponsorTimes" WHERE votes=5 AND locked=1 AND hidden=0 AND "shadowHidden"=0 AND "videoDuration"=90`, 1)
	f.request("POST", target+"&category=outro&userID=owner", "", "", 200)
	f.check(f.private, `SELECT count(*) FROM "categoryVotes"`, 0)
	f.request("POST", target+"&category=outro&userID=vip", "", "", 200)
	f.check(f.db, `SELECT count(*) FROM "sponsorTimes" WHERE category='outro'`, 1)
	f.check(f.db, `SELECT votes FROM "categoryVotes" WHERE category='outro'`, 500)
	f.check(f.private, `SELECT count(*) FROM "categoryVotes"`, 2)
	f.exec(`INSERT INTO warnings ("userID","issuerUserID","issueTime",enabled,reason,type) VALUES ($1,'mod',$2,1,'test reason',0)`, identity.Hash("vip", 5000), time.Now().UnixMilli())
	if msg := f.request("GET", target+"&type=0&userID=vip", "", "", 403); !strings.Contains(msg, "test reason") {
		t.Fatal(msg)
	}
	f.check(f.db, `SELECT votes FROM "sponsorTimes"`, 5)
}
func TestViewAnalyticsAndRollback(t *testing.T) {
	f := setup(t)
	for range 2 {
		f.request("POST", "viewedVideoSponsorTime", `{"UUID":"target"}`, "", 200)
	}
	f.check(f.private, `SELECT saved_ms FROM segment_daily_stats`, 12000)
	f.check(f.private, `SELECT skip_count FROM segment_daily_stats`, 2)
	f.exec(`UPDATE "sponsorTimes" SET "shadowHidden"=1`)
	f.request("GET", "viewedVideoSponsorTime?UUID=target", "", "", 200)
	f.check(f.db, `SELECT views FROM "sponsorTimes"`, 2)
	f.exec(`UPDATE "sponsorTimes" SET "shadowHidden"=0`)
	if _, err := f.private.Exec(`DROP TABLE segment_daily_stats`); err != nil {
		t.Fatal(err)
	}
	f.request("GET", "viewedVideoSponsorTime?UUID=target", "", "", 500)
	f.check(f.db, `SELECT views FROM "sponsorTimes"`, 2)
	f.request("GET", "viewedVideoSponsorTime?UUID=unknown", "", "", 200)
}
func TestScoreRollbackAndBan(t *testing.T) {
	f := setup(t)
	f.exec(`INSERT INTO "vipUsers" ("userID") VALUES ($1)`, identity.Hash("vip", 5000))
	if f.pg {
		f.exec(`ALTER TABLE "sponsorTimes" ADD CHECK(votes<=4)`)
	} else {
		f.exec(`CREATE TRIGGER fail_vote BEFORE UPDATE OF votes ON "sponsorTimes" BEGIN SELECT RAISE(ABORT,'failed vote'); END`)
	}
	f.request("GET", target+"&type=1&userID=vip", "", "", 500)
	f.check(f.private, `SELECT count(*) FROM votes`, 0)
	f.exec(`INSERT INTO "shadowBannedIPs" ("hashedIP") VALUES ($1)`, identity.Hash("192.0.2.1salt", 5000))
	f.request("GET", target+"&type=0&userID=owner", "", "", 200)
	f.check(f.db, `SELECT count(*) FROM "shadowBannedUsers"`, 1)
	f.check(f.db, `SELECT "shadowHidden" FROM "sponsorTimes"`, 1)
	f.check(f.private, `SELECT count(*) FROM votes`, 0)
}

func TestNonfiniteViewDuration(t *testing.T) {
	f := setup(t)
	f.exec(`UPDATE "sponsorTimes" SET "endTime"=$1`, math.Inf(1))
	f.request("POST", "viewedVideoSponsorTime", `{"UUID":"target"}`, "", 200)
	f.check(f.private, `SELECT saved_ms FROM segment_daily_stats`, 0)
	f.check(f.private, `SELECT skip_count FROM segment_daily_stats`, 1)
}

func TestVideoChannelIDs(t *testing.T) {
	for _, tc := range []struct{ mid, want string }{{`"ChannelID"`, "ChannelID"}, {`12345678901234567`, "12345678901234567"}} {
		t.Run(tc.want, func(t *testing.T) {
			api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				fmt.Fprintf(w, `{"code":0,"data":{"owner":{"mid":%s},"pages":[{"cid":24,"duration":90}]}}`, tc.mid)
			}))
			defer api.Close()
			h := service{cfg: object{"bilibiliApiURL": api.URL}}
			d := h.details(t.Context(), "video")
			if d.author != tc.want || d.duration("24") != 90 {
				t.Fatalf("unexpected metadata %+v", d)
			}
		})
	}
}

func TestRedisLockTempVIPAndInvalidation(t *testing.T) {
	raw := os.Getenv("VOTES_TEST_REDIS_URL")
	if raw == "" {
		t.Skip("requires disposable Redis")
	}
	cfg := object{"redis": object{"enabled": true, "url": raw, "useCompression": true}}
	f := setupConfig(t, cfg)
	var ctx context.Context
	f.store.Wrap(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) { ctx = r.Context() })).ServeHTTP(httptest.NewRecorder(), httptest.NewRequestWithContext(t.Context(), "GET", "/", nil))
	client := metrics.RedisClient(ctx)
	if client == nil {
		t.Fatal("cache middleware did not lend its Redis client")
	}
	actor := identity.Hash("guest", 5000)
	lock := "voteOnSponsorTime:target." + actor
	key := cache.SegmentsKey("video", "YouTube") + ".c"
	if err := f.store.Set(ctx, "vip.temp."+actor, []byte("42"), time.Minute); err != nil {
		t.Fatal(err)
	}
	for k, v := range map[string]string{"vip.temp." + actor: "other-channel", lock: "already voting", key: "stale"} {
		if err := client.Set(ctx, k, v, time.Minute).Err(); err != nil {
			t.Fatal(err)
		}
	}
	f.exec(`UPDATE "sponsorTimes" SET hidden=1`)
	f.request("GET", target+"&type=1&userID=guest", "", "", 429)
	f.check(f.private, `SELECT count(*) FROM votes`, 0)
	if err := client.Del(ctx, lock).Err(); err != nil {
		t.Fatal(err)
	}
	f.request("GET", target+"&type=1&userID=guest", "", "", 200)
	f.check(f.db, `SELECT count(*) FROM "sponsorTimes" WHERE votes=5 AND hidden=0 AND locked=0`, 1)
	if count, err := client.Exists(ctx, key, lock).Result(); err != nil || count != 0 {
		t.Fatalf("stale cache or lock %d, %v", count, err)
	}
}

func TestConcurrentBallots(t *testing.T) {
	f := setup(t)
	const count = 5
	done := make(chan int, count)
	for i := range count {
		user := fmt.Sprintf("vip%d", i)
		f.exec(`INSERT INTO "vipUsers" ("userID") VALUES ($1)`, identity.Hash(user, 5000))
	}
	for i := range count {
		go func() {
			w := httptest.NewRecorder()
			r := httptest.NewRequest("GET", fmt.Sprintf("/api/%s&type=1&userID=vip%d", target, i), nil)
			f.mux.ServeHTTP(w, r)
			done <- w.Code
		}()
	}
	for range count {
		if code := <-done; code != 200 {
			t.Errorf("concurrent ballot returned %d", code)
		}
	}
	f.check(f.private, `SELECT count(*) FROM votes`, count)
	f.check(f.db, `SELECT votes FROM "sponsorTimes"`, 4+count)
}

func TestEligibilitySameIPAndStaleDuration(t *testing.T) {
	f := setup(t)
	f.request("POST", target+"&type=1&userID=first", "", "", 200)
	f.check(f.private, `SELECT count(*) FROM votes`, 0)
	for _, user := range []string{"first", "second"} {
		f.exec(`INSERT INTO "sponsorTimes" ("videoID","startTime","endTime",votes,"UUID","userID","timeSubmitted",views,category,"shadowHidden") VALUES ('other',1,2,0,$1,$2,0,0,'intro',0)`, user, identity.Hash(user, 5000))
	}
	for _, user := range []string{"first", "second"} {
		f.request("POST", target+"&type=1&userID="+user, "", "", 200)
	}
	f.check(f.private, `SELECT count(*) FROM votes`, 1)
	f.check(f.db, `SELECT votes FROM "sponsorTimes" WHERE "UUID"='target'`, 5)
	f.exec(`UPDATE "sponsorTimes" SET "videoDuration"=100 WHERE "UUID"='target'`)
	f.request("POST", target+"&type=0&userID=first", "", "", 200)
	f.check(f.db, `SELECT count(*) FROM "sponsorTimes" WHERE "UUID"='target' AND votes=3 AND hidden=1`, 1)
}
