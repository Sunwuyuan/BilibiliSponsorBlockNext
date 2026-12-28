package site

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"bsb/goapi/internal/federation"

	_ "github.com/lib/pq"
	_ "github.com/mattn/go-sqlite3"
)

func siteMux(t *testing.T) *http.ServeMux {
	mux, _ := siteDB(t)
	return mux
}

func siteDB(t *testing.T) (*http.ServeMux, *sql.DB) {
	t.Helper()
	t.Setenv("POSTGRES_DB", "site_test")
	t.Setenv("ANALYTICS_DB_NAME", "")
	t.Setenv("POSTGRES_USER", "site_test")
	t.Setenv("STATS_DATA_FILE", filepath.Join(t.TempDir(), "statistics.json"))
	driver, dsn := "sqlite3", ":memory:"
	if pg := os.Getenv("SITE_TEST_POSTGRES_DSN"); pg != "" {
		driver, dsn = "postgres", pg
	}
	db, err := sql.Open(driver, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	db.SetMaxOpenConns(1)
	_, err = db.Exec(`
 CREATE TEMP TABLE "sponsorTimes"("videoID" text,"userID" text,"UUID" text,"startTime" double precision,"endTime" double precision,"timeSubmitted" bigint,votes integer,views integer,category text,"actionType" text,hidden integer,"shadowHidden" integer,locked integer,description text,"userAgent" text,"videoDuration" double precision);
 CREATE TEMP TABLE "userNames"("userID" text,"userName" text); CREATE TEMP TABLE "vipUsers"("userID" text); CREATE TEMP TABLE config(key text,value text);
 CREATE TEMP TABLE "lockCategories"("videoID" text,"actionType" text,category text,reason text); CREATE TEMP TABLE "portVideo"("bvID" text,"UUID" text,"ytbID" text,cid text,votes integer,hidden integer,"userID" text);
 CREATE TEMP TABLE warnings("userID" text,reason text,enabled integer); CREATE TEMP TABLE "shadowBannedUsers"("userID" text);
 INSERT INTO "sponsorTimes" VALUES('av1','user','a',3.456,65.456,0,1,60,'intro','skip',0,0,1,'','','70'),('av1','other','b',0,1,1000,-2,4,'other','mute',0,1,0,'','','70');
 INSERT INTO "userNames" VALUES('user','A%_b'); INSERT INTO "vipUsers" VALUES('user'); INSERT INTO config VALUES('updated','2024-01-01T16:01:00Z');
 INSERT INTO "portVideo" VALUES('av1','z','yt','c',0,0,'user'); INSERT INTO warnings VALUES('user','reason',1),('user','old',0);
 INSERT INTO "lockCategories" VALUES('av1','skip','sponsor','locked');`)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	Register(mux, db, driver == "postgres", nil)
	return mux, db
}

func TestReportingDisabled(t *testing.T) {
	t.Setenv("STATS_DATA_FILE", "")
	mux := http.NewServeMux()
	Register(mux, nil, true, nil)
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, httptest.NewRequest("GET", "/api/site/install/", nil))
	if w.Code != 404 {
		t.Fatal(w.Code)
	}
}

func TestSnapshotReadErrors(t *testing.T) {
	path := filepath.Join(t.TempDir(), "stats.json")
	t.Setenv("STATS_DATA_FILE", path)
	if err := os.WriteFile(path, []byte(`{"summary":{}} {}`), 0600); err != nil {
		t.Fatal(err)
	}
	s := server{file: &snapshotFile{}}
	if _, err := s.snapshot(t.Context()); err == nil {
		t.Fatal("accepted concatenated snapshot documents")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := s.snapshot(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled read returned %v", err)
	}
}

func TestArchiveSnapshot(t *testing.T) {
	dsn := os.Getenv("SITE_TEST_POSTGRES_DSN")
	if dsn == "" {
		t.Skip("requires SITE_TEST_POSTGRES_DSN")
	}
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	_, err = db.Exec(`CREATE TEMP TABLE stats_state(id integer,payload jsonb);CREATE TEMP TABLE stats_daily(date date,payload jsonb);CREATE TEMP TABLE stats_hourly_snapshot(source_updated_at text,payload jsonb);
 INSERT INTO stats_state VALUES(1,'{"summary":{"dau":3}}'); INSERT INTO stats_daily VALUES('2026-01-02','2'),('2026-01-01','1');`)
	if err != nil {
		t.Fatal(err)
	}
	doc, err := archiveSnapshot(t.Context(), db)
	if err != nil {
		t.Fatal(err)
	}
	days := items(doc, "activity")
	if len(days) != 2 || days[0] != 1.0 || len(items(doc, "skipSnapshots")) != 0 || summary(doc).(map[string]any)["dau"] != 3.0 {
		t.Fatal(doc)
	}
}

type transportFunc func(*http.Request) (*http.Response, error)

func (f transportFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func TestTotalsAndRankings(t *testing.T) {
	mux := siteMux(t)
	orig := http.DefaultClient
	t.Cleanup(func() { http.DefaultClient = orig })
	http.DefaultClient = &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
		body := map[string]string{"img.shields.io": "<title>users: 1.5k</title>", "addons.mozilla.org": `{"average_daily_users":2}`, "microsoftedge.microsoft.com": `{"activeInstallCount":5}`, "counter.test": `{"userCount":2000}`}[r.URL.Host]
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{}}, nil
	})}
	t.Setenv("STATS_USER_COUNTER_URL", "https://counter.test")
	total := getJSON(t, mux, "/stats/api/total?countContributingUsers=true", 200)
	if total["minutesSaved"] != 62.0 || total["userCount"] != 2.0 || total["activeUsers"] != 1507.0 || total["apiUsers"] != 2000.0 {
		t.Fatal(total)
	}
	top := getJSON(t, mux, "/api/getTopUsers?sortType=2&categoryStats=true&pageSize=1", 200)
	if top["categoryStats"].([]any)[0].([]any)[1] != 1.0 || top["portVideo"].([]any)[0] != 1.0 {
		t.Fatal(top)
	}
	t.Setenv("STATS_MAX_REWARD_TIME_PER_SEGMENT_SECONDS", "10")
	cat := getJSON(t, mux, "/stats/api/top-category-users?sortType=0&category=intro", 200)
	if cat["minutesSaved"].([]any)[0] != 10.0 || cat["votes"].([]any)[0] != 1.0 {
		t.Fatal(cat)
	}
	if empty := getJSON(t, mux, "/api/getTopCategoryUsers?sortType=2&category=padding", 200); len(empty["userNames"].([]any)) != 0 {
		t.Fatal(empty)
	}
}

func getJSON(t *testing.T, mux *http.ServeMux, path string, status int) object {
	t.Helper()
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
	if w.Code != status {
		t.Fatalf("%s: %d %s", path, w.Code, w.Body)
	}
	var doc object
	if err := json.Unmarshal(w.Body.Bytes(), &doc); err != nil {
		t.Fatal(err)
	}
	return doc
}

func TestSegmentPages(t *testing.T) {
	mux := siteMux(t)
	before := timestamp(time.Now())
	v := getJSON(t, mux, "/api/site/video/av1/?category=padding&category=intro&username=%25_&votes_min=0.5", 200)
	rows := v["records"].([]any)
	if len(rows) != 1 {
		t.Fatal(rows)
	}
	row := rows[0].(map[string]any)
	if row["uuid"] != "a" || row["starttime"] != "00:03.456" || row["length"] != "01:02.000" || row["timesubmitted"] != "1970-01-01 08:00:00" || row["category"] != "过场/开场动画" || row["vip"] != true {
		t.Fatal(row)
	}
	if v["ignored"] != 1.0 || v["submissions"] != 1.0 || len(v["youtube_bindings"].([]any)) != 1 || len(v["locks"].([]any)) != 1 || v["updated"].(string) < before || v["updated"].(string) > timestamp(time.Now()) {
		t.Fatal(v)
	}
	u := getJSON(t, mux, "/api/site/uuid/a", 200)
	if u["start"] != 1.0 || len(u["records"].([]any)) != 2 || u["username"] != "A%_b" || u["youtube_bindings"] != nil {
		t.Fatal(u)
	}
	profile := getJSON(t, mux, "/api/site/userid/user/", 200)
	if len(profile["warnings"].([]any)) != 1 || profile["vip"] != true {
		t.Fatal(profile)
	}
	getJSON(t, mux, "/api/site/userid/PORT/", 200)
	getJSON(t, mux, "/api/site/userid/nope/", 404)
	getJSON(t, mux, "/api/site/uuid/nope/", 404)
	index := getJSON(t, mux, "/api/site/browser/?username=A%25_b", 200)
	if index["account_search"].(map[string]any)["ids"].([]any)[0] != "user" {
		t.Fatal(index)
	}
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, httptest.NewRequest("GET", "/api/site/browser/?videoid=https://www.bilibili.com/video/av123/", nil))
	if w.Code != 302 || w.Header().Get("Location") != "/api/site/video/av123/" {
		t.Fatal(w)
	}
	getJSON(t, mux, "/api/site/browser/?videoid=invalid", 404)
}

func TestBrowserJournal(t *testing.T) {
	mux, db := siteDB(t)
	if _, err := db.Exec(`INSERT INTO "sponsorTimes" VALUES ('av1','user','hidden',1,2,3000,0,0,'intro','skip',1,0,0,'','','70'); ALTER TABLE "sponsorTimes" ADD COLUMN cid text DEFAULT '42'`); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	t.Setenv("BSB_FEDERATION_DIR", dir)
	t.Setenv("BSB_FEDERATION_ORIGIN", "http://localhost:9000")
	if err := federation.Register(mux, db, os.Getenv("SITE_TEST_POSTGRES_DSN") != "", object{"mode": "development"}); err != nil {
		t.Fatal(err)
	}
	defer federation.Close(mux)
	j, err := sql.Open("sqlite3", filepath.Join(dir, "journal.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer j.Close()
	_, err = j.Exec(`INSERT INTO peers(url,mode) VALUES ('https://blocked.invalid','blocked');
INSERT INTO fed_names VALUES ('https://a.invalid','remote','Name%_test',1,1);
INSERT INTO fed_segments VALUES
 ('https://a.invalid','hidden','remote','av1','','',1,2,'intro','skip',88,8000,8000,1,1),
 ('https://a.invalid','withdrawn','remote','av1','','',1,2,'intro','skip',88,8000,8000,0,2),
 ('https://blocked.invalid','blocked','remote','av1','','',1,2,'intro','skip',88,8000,8000,1,3),
 ('https://b.invalid','r01','remote','av1','','',1,2,'intro','skip',80,2100,2100,1,4);
INSERT INTO fed_ports VALUES ('https://a.invalid','z','remote','av1','','yt','c',9,600,600,1,5), ('https://a.invalid','p','remote','av1','','yt2','b',1,600,600,1,6);`)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 51; i++ {
		_, err = j.Exec(`INSERT INTO fed_segments VALUES ('https://a.invalid',?,'remote','av1','','42',3.5,5,'intro','skip',?,?,?,1,?)`, fmt.Sprintf("r%02d", i), i, 2000+i*100, 2000+i*100, i+1)
		if err != nil {
			t.Fatal(err)
		}
	}
	if filtered := getJSON(t, mux, "/api/site/browser/?votes_min=50", 200); filtered["pages"] != 1.0 || len(filtered["records"].([]any)) != 2 {
		t.Fatal(filtered)
	}
	for sort, expected := range map[string]map[int]string{
		"-timesubmitted": {0: "r50", 25: "r25", 40: "hidden", 41: "r10", 53: "a"},
		"timesubmitted":  {0: "a", 53: "r50"},
		"-votes":         {0: "r01", 1: "r50", 53: "b"},
		"username":       {0: "a", 1: "hidden", 53: "b"},
		"uuid":           {0: "a", 1: "b", 53: "r50"},
		"-views":         {0: "a", 2: "hidden", 3: "r00"},
	} {
		var got []string
		seen := map[string]bool{}
		for page := 1; page <= 3; page++ {
			d := getJSON(t, mux, fmt.Sprintf("/api/site/browser/?page=%d&sort=%s", page, sort), 200)
			rs := d["records"].([]any)
			if d["pages"] != 3.0 || d["number"] != float64(page) || len(rs) != min(25, 54-(page-1)*25) {
				t.Fatal(sort, page, len(rs), d["pages"])
			}
			for _, r := range rs {
				id := r.(object)["uuid"].(string)
				if seen[id] || id == "withdrawn" || id == "blocked" {
					t.Fatal(sort, id)
				}
				seen[id] = true
				got = append(got, id)
			}
		}
		for index, want := range expected {
			if got[index] != want {
				t.Fatalf("%s at %d: got %s, want %s", sort, index, got[index], want)
			}
		}
	}
	v := getJSON(t, mux, "/api/site/video/av1/?votes_min=50&category=intro&actiontype=skip&username=%25_test&sort=-votes", 200)
	rows := v["records"].([]any)
	if v["submissions"] != 52.0 || v["ignored"] != 1.0 || v["hidden"] != 1.0 || len(rows) != 2 || rows[0].(object)["origin"] != "https://b.invalid" || rows[1].(object)["uuid"] != "r50" {
		t.Fatal(v)
	}
	if ports := v["youtube_bindings"].([]any); len(ports) != 2 || ports[0].(object)["uuid"] != "p" {
		t.Fatal(ports)
	}
	if rs := getJSON(t, mux, "/api/site/video/av1/?views_max=0", 200)["records"].([]any); len(rs) != 1 || rs[0].(object)["uuid"] != "hidden" {
		t.Fatal(rs)
	}
	d := getJSON(t, mux, "/api/site/uuid/r01/?votes_max=0", 200)
	r := d["target"].(object)
	if d["target_origin"] != "https://b.invalid" || len(d["target_origins"].([]any)) != 2 || r["views"] != nil || r["duration"] != nil || r["votes"] != "80" || d["username"] != "Name%_test" {
		t.Fatal(d)
	}
	getJSON(t, mux, "/api/site/uuid/r01/?local=1", 404)
	if target := getJSON(t, mux, "/api/site/uuid/r02/", 200)["target"].(object); target["duration"] != "01:10.000" || target["duration_local"] != true {
		t.Fatal(target)
	}
	u := getJSON(t, mux, "/api/site/userid/remote/?page=3", 200)
	if u["user_submissions"] != 51.0 || u["views"] != nil || u["views_partial"] != true || len(u["records"].([]any)) != 1 {
		t.Fatal(u)
	}
	if ids := getJSON(t, mux, "/api/site/browser/?username=Name%25_test", 200)["account_search"].(object)["ids"].([]any); len(ids) != 1 || ids[0] != "remote" {
		t.Fatal(ids)
	}
	if _, err = j.Exec(`INSERT INTO stats_cursor VALUES ('https://a.invalid','epoch',51,1,100),('https://b.invalid','epoch',1,1,100);
INSERT INTO stats_in SELECT origin,'epoch',uuid,seq,CASE WHEN uuid='r01' THEN 999 ELSE 0 END,95.5 FROM fed_segments WHERE origin='https://a.invalid';`); err != nil {
		t.Fatal(err)
	}
	if target := getJSON(t, mux, "/api/site/uuid/r01/", 200)["target"].(object); target["views"] != nil || target["duration"] != nil {
		t.Fatal("stats leaked across origins", target)
	}
	if target := getJSON(t, mux, "/api/site/uuid/r02/", 200)["target"].(object); target["views"] != "0" || target["duration"] != "01:35.500" || target["duration_local"] != nil {
		t.Fatal(target)
	}
	if _, err = j.Exec(`INSERT INTO stats_in VALUES('https://b.invalid','epoch','r01',4,123,180)`); err != nil {
		t.Fatal(err)
	}
	if rs := getJSON(t, mux, "/api/site/video/av1/?views_min=100&sort=-views", 200)["records"].([]any); len(rs) != 1 || rs[0].(object)["views"] != "123" {
		t.Fatal(rs)
	}
	if u := getJSON(t, mux, "/api/site/userid/remote/", 200); u["views"] != 123.0 || u["views_partial"] != false {
		t.Fatal(u)
	}
}

func TestCommunityRanges(t *testing.T) {
	var activity []any
	for i := range 92 {
		date := time.Date(2026, 1, 1+i, 0, 0, 0, 0, time.UTC).Format(time.DateOnly)
		activity = append(activity, object{"date": date, "dailySubmissions": 1, "dailyCoveredVideos": 1, "dau": 1})
	}
	doc := object{"activity": activity, "summary": object{"coveredVideos": 92, "mau30": 10, "totalSubmissions": 100, "communitySubmissions": 95, "contributorCount": 20}}
	remote := federation.CommunityStats{CoveredVideos: 2, Active30: 1, TotalSubmissions: 5, CommunitySubmissions: 4, Contributors: 2, Days: map[string]federation.DailyActivity{"2026-01-02": {Contributors: 1, Submissions: 3, Videos: 2}}}
	for _, query := range []string{"days=7", "page=4", "since=2026-01-02&until=2026-04-01"} {
		q, _ := url.ParseQuery(query)
		page := overviewPage(doc, remote, q)
		days := page["days"].([]any)
		sum := page["summary"].(object)
		if sum["coveredVideos"] != 94.0 || sum["mau30"] != 11.0 || sum["totalSubmissions"] != 105.0 || sum["communitySubmissions"] != 99.0 || sum["contributorCount"] != 22.0 {
			t.Fatal(sum)
		}
		switch query {
		case "days=7":
			if len(days) != 7 {
				t.Fatal(len(days))
			}
		case "page=4":
			if len(days) != 2 || days[0].(object)["dailySubmissions"] != 4.0 {
				t.Fatal(days)
			}
		default:
			if len(days) != 90 || days[89].(object)["dailySubmissions"] != 4.0 {
				t.Fatal(len(days))
			}
		}
	}
}

func TestStatsPages(t *testing.T) {
	mux := siteMux(t)
	path := filepath.Join(t.TempDir(), "stats.json")
	t.Setenv("STATS_DATA_FILE", path)
	getJSON(t, mux, "/stats/api/overview", 503)
	err := os.WriteFile(path, []byte(`{"generatedAt":"t","summary":{"dau":2},"activity":[1,2],"hourlyContribution":{"points":[3,4]}}`), 0600)
	if err != nil {
		t.Fatal(err)
	}
	home := getJSON(t, mux, "/api/site/", 200)
	if home["summary"].(map[string]any)["dau"] != 2.0 || home["leaders"].([]any)[0].([]any)[0] != "A%_b" {
		t.Fatal(home)
	}
	stats := getJSON(t, mux, "/api/site/stats/?accounts=1", 200)
	if stats["leaders"].([]any)[0].([]any)[4] != "user" {
		t.Fatal(stats)
	}
	overview := getJSON(t, mux, "/api/site/stats/overview/", 200)
	if overview["days"].([]any)[0] != 2.0 {
		t.Fatal(overview)
	}
	target := "/stats/api/overview?collection=hourlyContribution&pageSize=1&page=2"
	doc := getJSON(t, mux, target, 200)
	if doc["items"].([]any)[0] != 4.0 {
		t.Fatal(doc)
	}
	w := httptest.NewRecorder()
	req := httptest.NewRequest("GET", target, nil)
	req.Header.Set("If-None-Match", `W/"stats-t-hourlyContribution-2-1"`)
	mux.ServeHTTP(w, req)
	if w.Code != 304 || w.Body.Len() != 0 {
		t.Fatal(w)
	}
	w = httptest.NewRecorder()
	mux.ServeHTTP(w, httptest.NewRequest("GET", "/stats/api/overview?pageSize=101", nil))
	if w.Code != 400 {
		t.Fatal(w.Code)
	}
	if days := getJSON(t, mux, "/api/getDaysSavedFormatted", 200); days["daysSaved"] != "0.04" {
		t.Fatal(days)
	}
	if days := getJSON(t, mux, "/stats/api/overview", 200)["activity"].([]any); days[0] != 1.0 {
		t.Fatal(days)
	}
	next := path + ".new"
	if err := os.WriteFile(next, []byte(`{"generatedAt":"new","activity":[3]}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(next, path); err != nil {
		t.Fatal(err)
	}
	if doc := getJSON(t, mux, "/stats/api/overview", 200); doc["generatedAt"] != "new" {
		t.Fatal(doc)
	}
}

func TestSiteRouting(t *testing.T) {
	mux := siteMux(t)
	for path, kind := range map[string]string{"install": "install", "donate": "support", "admin": "federationAdmin", "federation": "federation", "federation/admin": "federationAdmin", "pubkey/" + strings.Repeat("a", 64): "pubkey"} {
		doc := getJSON(t, mux, "/api/site/"+path, 200)
		if doc["kind"] != kind {
			t.Fatal(doc)
		}
	}
	getJSON(t, mux, "/api/site/pubkey/bad/", 404)
	getJSON(t, mux, "/api/site/unrecognized/", 404)
	for _, path := range []string{"/api/getTopUsers?sortType=5", "/api/getTopCategoryUsers?sortType=1&category=bad", "/stats/api/overview?collection=unknown"} {
		w := httptest.NewRecorder()
		if strings.HasPrefix(path, "/stats/api/overview") {
			if err := os.WriteFile(os.Getenv("STATS_DATA_FILE"), []byte(`{}`), 0600); err != nil {
				t.Fatal(err)
			}
		}
		mux.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		if w.Code != 400 {
			t.Fatalf("%s: %d", path, w.Code)
		}
	}
}
