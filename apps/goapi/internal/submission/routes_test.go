package submission

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"bsb/goapi/internal/cache"
	"bsb/goapi/internal/config"
	"bsb/goapi/internal/identity"
	"bsb/goapi/internal/status/metrics"
	"bsb/goapi/internal/storage"
)

func TestSubmission(t *testing.T) {
	for _, postgres := range []bool{false, true} {
		t.Run(map[bool]string{false: "SQLite", true: "Postgres"}[postgres], func(t *testing.T) {
			if postgres && os.Getenv("SUBMISSION_TEST_PG_HOST") == "" {
				t.Skip("requires a fresh disposable PostgreSQL database")
			}
			temp := t.TempDir()
			path := filepath.Join(temp, "config.json")
			if err := os.WriteFile(path, []byte(`{"mode":"test","globalSalt":"test-salt","categories":{"disabled":{"actions":["skip"],"enabled":false}}}`), 0600); err != nil {
				t.Fatal(err)
			}
			cfg, err := config.Load(path)
			if err != nil {
				t.Fatal(err)
			}
			folder := "../../../api/databases"
			cfg["schemaFolder"] = folder
			cfg["dbSchema"] = filepath.Join(folder, "_sponsorTimes.db.sql")
			cfg["privateDBSchema"] = filepath.Join(folder, "_private.db.sql")
			cfg["db"] = filepath.Join(temp, "public.db")
			cfg["privateDB"] = filepath.Join(temp, "private.db")
			if postgres {
				cfg["postgres"] = object{"enabled": true, "host": os.Getenv("SUBMISSION_TEST_PG_HOST"), "user": "postgres", "db": fmt.Sprintf("submission_test_%d", time.Now().UnixNano())}
			}
			db, private, pg, err := storage.Open(t.Context(), cfg)
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			defer private.Close()
			meta := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/x/web-interface/view" {
					t.Errorf("metadata path %s", r.URL.Path)
				}
				switch r.URL.Query().Get("bvid") {
				case "string-channel", "string-temporary":
					fmt.Fprint(w, `{"code":0,"data":{"owner":{"mid":"ExampleChannel"},"pages":[{"cid":"1","duration":100,"page":1}]}}`)
				case "missing-channel":
					fmt.Fprint(w, `{"code":0,"data":{"owner":{},"pages":[{"cid":1,"duration":100,"page":1}]}}`)
				default:
					fmt.Fprint(w, `{"code":0,"data":{"owner":{"mid":12},"pages":[{"cid":1,"duration":100,"page":1}]}}`)
				}
			}))
			defer meta.Close()
			cfg["bilibiliApiURL"] = meta.URL
			if redisURL := os.Getenv("SUBMISSION_TEST_REDIS_URL"); redisURL != "" {
				cfg["redis"] = object{"enabled": true, "url": redisURL, "useCompression": true}
			}
			store, err := cache.New(cfg)
			if err != nil {
				t.Fatal(err)
			}
			defer store.Close()
			mux := http.NewServeMux()
			Register(mux, db, private, pg, cfg)
			route := store.Wrap(mux)
			exec := func(q string, args ...any) {
				t.Helper()
				if _, e := db.Exec(bind(q), args...); e != nil {
					t.Fatal(e)
				}
			}
			checkCount := func(pool *sql.DB, q string, want int, args ...any) {
				t.Helper()
				var n int
				if e := pool.QueryRow(bind(q), args...).Scan(&n); e != nil || n != want {
					t.Fatalf("%s: got %d want %d err %v", q, n, want, e)
				}
			}
			secret := strings.Repeat("private", 6)
			actor := identity.Hash(secret, 5000)
			ip := identity.Hash("127.0.0.1test-salt", 5000)
			body := func(video string, start, end int) string {
				return fmt.Sprintf(`{"videoID":%q,"userID":%q,"segments":[{"segment":[%d,%d],"category":"sponsor"}]}`, video, secret, start, end)
			}
			post := func(payload, verified string, want int) string {
				t.Helper()
				r := httptest.NewRequest("POST", "/api/skipSegments", strings.NewReader(payload))
				r.Header.Set("Content-Type", "application/json")
				r = r.WithContext(identity.WithFederationUser(r.Context(), verified))
				w := httptest.NewRecorder()
				route.ServeHTTP(w, r)
				if w.Code != want {
					t.Fatalf("status %d want %d body %q", w.Code, want, w.Body.String())
				}
				return w.Body.String()
			}
			if os.Getenv("SUBMISSION_TEST_REDIS_URL") != "" {
				ctx := t.Context()
				store.Wrap(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) { ctx = r.Context() })).ServeHTTP(httptest.NewRecorder(), httptest.NewRequestWithContext(ctx, "GET", "/", nil))
				redisClient := metrics.RedisClient(ctx)
				if redisClient == nil {
					t.Fatal("cache middleware did not provide the shared Redis client")
				}
				key := "postSkipSegment:normal.1"
				if err := redisClient.Set(ctx, key, "other", time.Minute).Err(); err != nil {
					t.Fatal(err)
				}
				post(body("normal", 1, 5), "", 429)
				redisClient.Del(ctx, key)
				grant := "vip.temp." + actor
				redisClient.Set(ctx, grant, "99", time.Minute)
				post(body("temporary", 0, 90), "", 403)
				redisClient.Set(ctx, grant, "12", time.Minute)
				post(body("temporary", 0, 90), "", 200)
				post(body("string-temporary", 0, 90), "", 403)
				if err := redisClient.Set(ctx, grant, "ExampleChannel", time.Minute).Err(); err != nil {
					t.Fatal(err)
				}
				post(body("string-temporary", 0, 90), "", 200)
				redisClient.Del(ctx, grant)
				cacheKey := cache.SegmentsKey("normal", "YouTube")
				if err := store.Set(ctx, cacheKey, []byte(strings.Repeat("data", 100)), time.Minute); err != nil {
					t.Fatal(err)
				}
				post(body("normal", 1, 5), "", 200)
				if n := redisClient.Exists(ctx, cacheKey+".c").Val(); n != 0 {
					t.Fatal("stale segment cache")
				}
			} else {
				post(body("normal", 1, 5), "", 200)
			}
			checkCount(db, `SELECT count(*) FROM "sponsorTimes" WHERE "videoID"='normal' AND "userID"=? AND "videoDuration"=100 AND "shadowHidden"=0`, 1, actor)
			checkCount(private, `SELECT count(*) FROM "sponsorTimes" WHERE "videoID"='normal' AND "hashedIP"=?`, 1, ip)
			post(body("string-channel", 1, 5), "", 200)
			post(body("missing-channel", 1, 5), "", 400)
			checkCount(db, `SELECT count(*) FROM "videoInfo" WHERE "videoID"='normal' AND "channelID"='12'`, 1)
			checkCount(db, `SELECT count(*) FROM "videoInfo" WHERE "videoID"='string-channel' AND "channelID"='ExampleChannel' AND cid='1'`, 1)
			checkCount(db, `SELECT count(*) FROM "sponsorTimes" WHERE "UUID"='6c24e46d5674e6260e6277a38a568df324f97b1a9ab9b7eaa7aecbed51ba1d0d7'`, 1)
			post(body("normal", 1, 5), "", 409)
			post(body("normal", 5, 82), "", 403)
			post(body("normal", 5, 81), "", 200)
			post(body("normal", 50, 101), "", 400)
			post(body("changed", 1, 3), "", 200)
			exec(`UPDATE "sponsorTimes" SET "videoDuration"=200 WHERE "videoID"='changed'`)
			for _, lock := range [][3]string{{"sponsor", "skip", "1"}, {"intro", "mute", ""}, {"sponsor", "full", "1"}, {"poi_highlight", "poi", ""}, {"disabled", "skip", "1"}, {"intro", "mute", "2"}} {
				exec(`INSERT INTO "lockCategories" ("userID","videoID",category,"actionType",service,cid) VALUES ('mod','changed',?,?,'YouTube',?)`, lock[0], lock[1], lock[2])
			}
			post(body("changed", 1, 101), "", 400)
			checkCount(db, `SELECT hidden FROM "sponsorTimes" WHERE "videoID"='changed'`, 1)
			for _, lock := range [][3]string{{"sponsor", "full", "1"}, {"poi_highlight", "poi", ""}, {"disabled", "skip", "1"}, {"intro", "mute", "2"}} {
				checkCount(db, `SELECT COUNT(*) FROM "lockCategories" WHERE "videoID"='changed' AND category=? AND "actionType"=? AND cid=?`, 1, lock[0], lock[1], lock[2])
			}
			checkCount(db, `SELECT COUNT(*) FROM "lockCategories" WHERE "videoID"='changed'`, 4)
			exec(`INSERT INTO warnings ("userID","issuerUserID",enabled,reason,"issueTime") VALUES (?, 'mod',1,'read rules',2000000000000)`, actor)
			if msg := post(body("warn", 1, 5), "", 403); !strings.Contains(msg, "read rules") {
				t.Fatal(msg)
			}
			exec(`DELETE FROM warnings WHERE "userID"=?`, actor)
			exec(`INSERT INTO "lockCategories" ("userID","videoID",category,"actionType",service,reason,cid) VALUES ('mod','locked','sponsor','skip','YouTube','locked by mod','1')`)
			post(body("locked", 1, 5), "", 403)
			exec(`INSERT INTO "vipUsers" ("userID") VALUES (?)`, actor)
			post(body("locked", 0, 99), "", 200)
			exec(`DELETE FROM "vipUsers" WHERE "userID"=?`, actor)
			// A verified principal owns its rows directly. Passing its public ID as a secret derives another owner.
			signed := strings.Repeat("a", 64)
			signedBody := strings.Replace(body("signed", 1, 5), fmt.Sprintf(`"userID":%q,`, secret), "", 1)
			post(signedBody, signed, 200)
			post(body("signed", 6, 9), signed, 401)
			post(strings.Replace(body("unsigned", 1, 5), secret, signed, 1), "", 200)
			checkCount(db, `SELECT count(*) FROM "sponsorTimes" WHERE "userID"=?`, 1, signed)
			full := strings.Replace(body("full", 0, 0), `"category":"sponsor"`, `"category":"sponsor","actionType":"full"`, 1)
			post(full, "", 200)
			post(full, "", 200)
			checkCount(db, `SELECT votes FROM "sponsorTimes" WHERE "videoID"='full'`, 0)
			exec(`INSERT INTO "vipUsers" ("userID") VALUES (?)`, signed)
			post(strings.Replace(full, fmt.Sprintf(`"userID":%q,`, secret), "", 1), signed, 200)
			checkCount(db, `SELECT votes FROM "sponsorTimes" WHERE "videoID"='full'`, 1)
			checkCount(private, `SELECT COUNT(*) FROM votes WHERE "normalUserID"=?`, 1, signed)
			exec(`INSERT INTO "shadowBannedIPs" ("hashedIP") VALUES (?)`, ip)
			post(body("shadow", 1, 5), "", 200)
			checkCount(db, `SELECT COUNT(*) FROM "shadowBannedUsers" WHERE "userID"=?`, 1, actor)
			checkCount(db, `SELECT "shadowHidden" FROM "sponsorTimes" WHERE "videoID"='shadow'`, 1)
			checkCount(db, `SELECT "shadowHidden" FROM "sponsorTimes" WHERE "videoID"='locked'`, 0)
			hiddenFull := post(strings.Replace(full, `"full",`, `"hidden-full",`, 1), "", 200)
			var result []object
			if json.Unmarshal([]byte(hiddenFull), &result) != nil || len(result) != 0 {
				t.Fatal(hiddenFull)
			}
			// Force a private insert error while the public INSERT has already succeeded.
			if postgres {
				exec(`ALTER TABLE private."sponsorTimes" ADD CONSTRAINT test_reject_private CHECK ("videoID"!='rollback')`)
			} else {
				exec(`CREATE TRIGGER privateDB.test_reject_private BEFORE INSERT ON "sponsorTimes" WHEN NEW."videoID"='rollback' BEGIN SELECT RAISE(ABORT,'private insert failed'); END`)
			}
			post(body("rollback", 1, 5), "", 500)
			checkCount(db, `SELECT count(*) FROM "sponsorTimes" WHERE "videoID"='rollback'`, 0)
			checkCount(db, `SELECT count(*) FROM "videoInfo" WHERE "videoID"='rollback'`, 0)
		})
	}
}
