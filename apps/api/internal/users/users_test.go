package users

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"reflect"
	"testing"

	"bsb/goapi/internal/storage"

	_ "github.com/lib/pq"
	_ "github.com/mattn/go-sqlite3"
)

func TestQueries(t *testing.T) {
	t.Run("SQLite", func(t *testing.T) { testQueries(t, "sqlite3", ":memory:") })
	t.Run("Postgres", func(t *testing.T) {
		dsn := os.Getenv("GOAPI_USERS_TEST_POSTGRES")
		if dsn == "" {
			t.Skip("GOAPI_USERS_TEST_POSTGRES is unset")
		}
		testQueries(t, "postgres", dsn)
	})
}

// Supply distinct databases through Register and the injected reader to make
// accidental changes to the TypeScript useReplica flags visible in responses.
func TestReplicaEligibleQueries(t *testing.T) {
	open := func(label string, views int, banned bool) *sql.DB {
		db, err := sql.Open("sqlite3", ":memory:")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { db.Close() })
		db.SetMaxOpenConns(1)
		exec := func(query string, args ...any) {
			t.Helper()
			if _, err := db.Exec(query, args...); err != nil {
				t.Fatal(err)
			}
		}
		exec(`CREATE TABLE "userNames" ("userID" TEXT,"userName" TEXT);CREATE TABLE "vipUsers" ("userID" TEXT);CREATE TABLE "shadowBannedUsers" ("userID" TEXT);CREATE TABLE "sponsorTimes" ("userID" TEXT,"startTime" REAL,"endTime" REAL,views INTEGER,votes INTEGER,"shadowHidden" INTEGER)`)
		id := hashID("key")
		exec(`INSERT INTO "userNames" VALUES (?,?)`, id, label)
		exec(`INSERT INTO "sponsorTimes" VALUES (?,0,60,?,0,0),(?,0,60,?,0,1)`, id, views, id, views)
		if banned {
			exec(`INSERT INTO "shadowBannedUsers" VALUES (?)`, id)
		} else {
			exec(`INSERT INTO "vipUsers" VALUES (?)`, id)
		}
		return db
	}
	primary, other := open("primary", 2, false), open("reader", 7, true)
	readers, err := storage.OpenReaders(context.Background(), nil, other, other, false)
	if err != nil {
		t.Fatal(err)
	}
	defer readers.Close()
	mux := http.NewServeMux()
	Register(mux, primary, false, nil)
	for path, want := range map[string]string{"getUsername?userID=key": `{"userName":"reader"}`, "getViewsForUser?userID=key": `{"viewCount":7}`, "getSavedTimeForUser?userID=key": `{"timeSaved":7}`, "userInfo?userID=key&value=userName&value=vip&value=banned&value=segmentCount": `{"userName":"primary","vip":true,"banned":true,"minutesSaved":7,"segmentCount":2}`, "userStats?userID=key": `{"userID":"` + hashID("key") + `","userName":"primary","overallStats":{"minutesSaved":2,"segmentCount":2}}`} {
		r := httptest.NewRequest("GET", "/api/"+path, nil)
		r = r.WithContext(storage.WithReaders(r.Context(), readers))
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		var got, expected any
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
			t.Fatal(path, w.Body, err)
		}
		if err := json.Unmarshal([]byte(want), &expected); err != nil {
			t.Fatal(err)
		}
		if w.Code != 200 || !reflect.DeepEqual(got, expected) {
			t.Fatalf("%s: %s", path, w.Body)
		}
	}
}

func testQueries(t *testing.T, driver, dsn string) {
	db, err := sql.Open(driver, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	a := api{postgres: driver == "postgres"}
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := db.Exec(a.bind(query), args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`CREATE TEMP TABLE "sponsorTimes" ("UUID" TEXT,"videoID" TEXT,"userID" TEXT,"category" TEXT,"actionType" TEXT,"service" TEXT,"startTime" REAL,"endTime" REAL,"views" INTEGER,"votes" INTEGER,"shadowHidden" INTEGER,"locked" INTEGER,"timeSubmitted" BIGINT)`)
	exec(`CREATE TEMP TABLE "userNames" ("userID" TEXT,"userName" TEXT)`)
	exec(`CREATE TEMP TABLE "vipUsers" ("userID" TEXT)`)
	exec(`CREATE TEMP TABLE "shadowBannedUsers" ("userID" TEXT)`)
	exec(`CREATE TEMP TABLE "lockCategories" ("category" TEXT,"videoID" TEXT,"service" TEXT)`)
	exec(`CREATE TEMP TABLE "warnings" ("userID" TEXT,"reason" TEXT,"enabled" INTEGER,"type" INTEGER,"issueTime" BIGINT)`)
	const id = "951f947bd603ac7a4877417413a6de44f89c5de3678d3106e283fd8da2bfe52a"
	exec(`INSERT INTO "userNames" VALUES (?, 'one%_two'),('other','oneXXtwo')`, id)
	exec(`INSERT INTO "vipUsers" VALUES (?)`, id)
	for i, row := range []struct {
		cat, action          string
		votes, shadow, views int
	}{{"sponsor", "skip", 0, 0, 4}, {"intro", "mute", -1, 0, 2}, {"sponsor", "skip", -2, 0, 5}, {"intro", "full", 1, 1, 8}} {
		exec(`INSERT INTO "sponsorTimes" VALUES (?, 'video', ?, ?, ?, 'YouTube', 0, 120, ?, ?, ?, 0, ?)`, string(rune('a'+i)), id, row.cat, row.action, row.views, row.votes, row.shadow, i)
	}
	mux := http.NewServeMux()
	Register(mux, db, a.postgres, map[string]any{"maxRewardTimePerSegmentInSeconds": 30, "categories": map[string]any{"sponsor": map[string]any{"enabled": true}, "intro": map[string]any{"enabled": false}}})
	check := func(path string, code int, want string) {
		t.Helper()
		res := httptest.NewRecorder()
		mux.ServeHTTP(res, httptest.NewRequest("GET", "/api/"+path, nil))
		if res.Code != code {
			t.Fatalf("%s: %d %s", path, res.Code, res.Body)
		}
		if code >= 400 {
			kind := "text/html; charset=utf-8"
			if want == "" {
				want = http.StatusText(code)
				kind = "text/plain; charset=utf-8"
			}
			if res.Body.String() != want || res.Header().Get("Content-Type") != kind {
				t.Fatalf("%s: got %q (%s), want %q (%s)", path, res.Body.String(), res.Header().Get("Content-Type"), want, kind)
			}
			return
		}
		if want != "" {
			var got, expected any
			if err := json.Unmarshal(res.Body.Bytes(), &got); err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal([]byte(want), &expected); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, expected) {
				t.Fatalf("%s: got %s want %s", path, res.Body, want)
			}
		}
	}
	check("userID?username="+url.QueryEscape("e%_"), 200, `[{"userName":"one%_two","userID":"`+id+`"}]`)
	check("userID?username=one&exact=true", 404, "")
	check("userID?username=ab", 400, "")
	check("userID?username=missing", 404, "")
	check("userStats", 400, "Invalid userID or publicUserID parameter")
	check("userInfo", 400, "Invalid userID or publicUserID parameter")
	for _, path := range []string{"getUsername", "isUserVIP", "getSavedTimeForUser", "getViewsForUser"} {
		check(path, 400, "")
	}
	check("getUsername?userID=private", 200, `{"userName":"one%_two"}`)
	check("isUserVIP?userID=private", 200, `{"vip":true,"hashedUserID":"`+id+`"}`)
	check("getViewsForUser?userID=private", 200, `{"viewCount":11}`)
	check("getSavedTimeForUser?userID=private", 200, `{"timeSaved":2}`)
	check("getSavedTimeForUser?userID=unknown", 404, "")
	check("getViewsForUser?userID=unknown", 404, "")
	check("userStats?userID=private&publicUserID=other&fetchCategoryStats=true&fetchActionTypeStats=true", 200, `{"userID":"`+id+`","userName":"one%_two","overallStats":{"minutesSaved":3,"segmentCount":2},"categoryCount":{"intro":1,"sponsor":1},"actionTypeCount":{"skip":1,"mute":1,"full":0,"poi":0}}`)
	check("userInfo?publicUserID="+id, 200, `{"userID":"`+id+`","userName":"one%_two","minutesSaved":3,"segmentCount":2,"ignoredSegmentCount":2,"viewCount":6,"ignoredViewCount":13,"warnings":0,"warningReason":"","reputation":0,"vip":true,"lastSegmentID":"d"}`)
	for _, query := range []string{"value%5B%5D=segmentCount&value%5B%5D=banned", "value[3]=banned&value[0]=segmentCount", "value=segmentCount&value[]=banned", "value=banned&value=segmentCount"} {
		check("userInfo?userID=private&"+query, 200, `{"minutesSaved":3,"segmentCount":2,"banned":false}`)
	}
	check("userInfo?userID=private&value[]=banned&values=%5B%22vip%22%5D", 200, `{"vip":true}`)
	for _, query := range []string{"value[]=", "value[1000]=banned", "value[flag]=banned", "value[0]=banned&value[0]=vip"} {
		check("userInfo?userID=private&"+query, 400, "No valid values specified")
	}
	exec(`INSERT INTO "shadowBannedUsers" VALUES (?)`, id)
	check("userInfo?userID=private&value%5B%5D=banned", 200, `{"banned":true}`)
	check("userInfo?publicUserID="+id+"&value=segmentCount&value=banned&value=permissions", 200, `{"minutesSaved":3,"segmentCount":3,"banned":true,"permissions":{"sponsor":true}}`)
	check("userInfo?publicUserID=unknown&values="+url.QueryEscape(`["lastSegmentID","reputation","userName","deArrowWarningReason","bogus"]`), 200, `{"lastSegmentID":null,"reputation":0,"userName":"unknown","deArrowWarningReason":0}`)
	check("userInfo?publicUserID=a&values=%7B", 400, "Invalid values JSON")
	check("userInfo?publicUserID=a&values=null", 400, "Invalid values")
	check("userInfo?publicUserID=a&value=x", 400, "No valid values specified")
	exec(`INSERT INTO "warnings" VALUES (?, 'old', 1, 0, 1), (?, 'recent', 1, 0, 2), (?, 'disabled', 0, 0, 3), (?, 'title', 1, 1, 4)`, id, id, id, id)
	check("userInfo?publicUserID="+id+"&value=warnings&value=warningReason&value=deArrowWarningReason", 200, `{"warnings":2,"warningReason":"recent","deArrowWarningReason":"title"}`)
	for i, votes := range []int{-1, -1, -1, 1, 1} {
		exec(`INSERT INTO "sponsorTimes" VALUES (?, 'video', 'voter', 'intro', 'skip', 'YouTube', 0, 120, 10, ?, 0, 0, 0)`, string(rune('j'+i)), votes)
	}
	check("userInfo?publicUserID=voter&value=reputation", 200, `{"reputation":-1.5}`)
	exec(`DROP TABLE "userNames"`)
	check("userID?username=missing", 500, "")
	res := httptest.NewRecorder()
	mux.ServeHTTP(res, httptest.NewRequest("POST", "/api/userInfo", nil))
	if res.Code != 405 {
		t.Fatalf("POST returned %d", res.Code)
	}
}
