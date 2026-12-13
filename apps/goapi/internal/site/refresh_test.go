package site

import (
	"bytes"
	"context"
	"database/sql"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"bsb/goapi/internal/jobs"
	"github.com/lib/pq"
)

// The worker opens its own reporting and analytics connections. Give them a
// disposable database so the test also exercises the real connection setup.
func statisticsDatabase(t *testing.T) *sql.DB {
	t.Helper()
	raw := os.Getenv("SITE_TEST_REFRESH_POSTGRES_URL")
	if raw == "" {
		t.Skip("set SITE_TEST_REFRESH_POSTGRES_URL to a PostgreSQL URL with CREATEDB for the scheduled refresh test")
	}
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	admin, err := sql.Open("postgres", raw)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { admin.Close() })
	name := fmt.Sprintf("site_stats_%d_%d", os.Getpid(), time.Now().UnixNano())
	quoted := pq.QuoteIdentifier(name)
	if _, err = admin.Exec("CREATE DATABASE " + quoted); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := admin.Exec("DROP DATABASE " + quoted); err != nil {
			t.Error(err)
		}
	})
	u.Path = "/" + name
	db, err := sql.Open("postgres", u.String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	password, _ := u.User.Password()
	for k, v := range map[string]string{"POSTGRES_DB": name, "POSTGRES_USER": u.User.Username(), "POSTGRES_HOST": u.Hostname(), "POSTGRES_PORT": u.Port(), "DB_PASSWORD": password, "ANALYTICS_DB_NAME": name, "ANALYTICS_DB_HOST": "", "ANALYTICS_DB_PORT": "", "ANALYTICS_DB_USER": "", "ANALYTICS_DB_PASSWORD": ""} {
		t.Setenv(k, v)
	}
	return db
}

func awaitStatistics(t *testing.T, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !condition() {
		if time.Now().After(deadline) {
			t.Fatal("timed out waiting for statistics refresh")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func startRefresh(t *testing.T, db *sql.DB) func() {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	wait := jobs.Start(ctx, db, nil, true, object{"mode": "production"})
	stop := sync.OnceFunc(func() { cancel(); wait() })
	t.Cleanup(stop)
	return stop
}

func TestScheduledRefresh(t *testing.T) {
	db := statisticsDatabase(t)
	path := filepath.Join(t.TempDir(), "statistics.json")
	t.Setenv("STATS_DATA_FILE", path)
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := db.Exec(q, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`CREATE TABLE config(key text PRIMARY KEY,value text); CREATE TABLE "sponsorTimes"("videoID" text,"userID" text,"timeSubmitted" bigint,service text,"shadowHidden" int,votes int,views int,"startTime" real,"endTime" real,category text);
 CREATE TABLE stats_state(id int PRIMARY KEY,source_updated_at text,generated_at text,payload jsonb);
 CREATE TABLE stats_daily(date date PRIMARY KEY,payload jsonb);
 CREATE TABLE stats_hourly_snapshot(source_updated_at text PRIMARY KEY,captured_at text,payload jsonb);`)
	end := time.Now().Truncate(time.Hour)
	exec(`INSERT INTO "sponsorTimes" VALUES ('a','alice',$1,'Bilibili',0,1,3,0,60,'intro'),('a','alice',$1,'Bilibili',0,1,2,0,60,'intro'),('a','bob',$2,'Bilibili',0,-2,5,0,60,'sponsor'),('a','PORT',$1,'Bilibili',0,1,4,0,60,'intro')`, end.UnixMilli(), end.Add(-24*time.Hour).UnixMilli())
	mux := http.NewServeMux()
	Register(mux, db, true, nil)
	getJSON(t, mux, "/stats/api/overview", 503)
	// A previous archive can seed history and extension fields when the file is absent.
	exec(`INSERT INTO stats_state VALUES(1,'2024-01-01T00:00:00.000Z','2024-01-01T00:00:00.000Z','{"extension":true}'); INSERT INTO stats_hourly_snapshot VALUES('2024-01-01T00:00:00.000Z','2024-01-01T00:00:00.000Z','{"sourceUpdatedAt":"2024-01-01T00:00:00.000Z"}')`)
	old := getJSON(t, mux, "/stats/api/overview", 200)
	if old["extension"] != true {
		t.Fatal(old)
	}
	run := func() {
		stop := startRefresh(t, db)
		awaitStatistics(t, func() bool { _, err := os.Stat(path); return err == nil })
		stop()
	}
	run()
	doc := getJSON(t, mux, "/stats/api/overview", 200)
	s := doc["summary"].(map[string]any)
	if doc["extension"] != true || len(items(doc, "skipSnapshots")) != 2 || len(items(doc, "hourlyContribution")) != 24 || s["communitySubmissions"] != 3.0 || s["skipCount"] != 9.0 || s["minutesSaved"] != 9.0 || s["contributorCount"] != 2.0 || s["coveredVideos"] != 1.0 || s["dau24h"] != 1.0 || s["totalSubmissions"] != 3.0 || s["mau30"] != 2.0 {
		t.Fatalf("unexpected summary %v", s)
	}
	cat := items(doc, "categoryDistribution")
	if len(cat) != 1 || cat[0].(map[string]any)["skipCount"] != 5.0 || len(items(doc, "contributorDistribution")) != 2 {
		t.Fatal(cat)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if archive := getJSON(t, mux, "/stats/api/overview", 200); !reflect.DeepEqual(doc, archive) {
		t.Fatal("archive and published snapshot differ")
	}
	run()
	doc = getJSON(t, mux, "/stats/api/overview", 200)
	seen := map[string]bool{}
	for _, item := range items(doc, "skipSnapshots") {
		source := item.(map[string]any)["sourceUpdatedAt"].(string)
		if seen[source] {
			t.Fatalf("duplicate entry for %s", source)
		}
		seen[source] = true
	}
	if !seen[doc["sourceUpdatedAt"].(string)] {
		t.Fatal("missing entry for latest hour")
	}
	published, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	// Hold the archive state row. Readers should see the previous file until
	// commit, and cancelling a blocked writer must leave the state untouched.
	lock, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Rollback()
	if _, err = lock.Exec(`SELECT id FROM stats_state WHERE id=1 FOR UPDATE`); err != nil {
		t.Fatal(err)
	}
	stop := startRefresh(t, db)
	awaitStatistics(t, func() bool {
		var locked bool
		err := db.QueryRow(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'INSERT INTO stats_state%')`).Scan(&locked)
		if err != nil {
			t.Fatal(err)
		}
		return locked
	})
	if got := getJSON(t, mux, "/stats/api/overview", 200); !reflect.DeepEqual(got, doc) {
		t.Fatal("reader observed uncommitted refresh")
	}
	stop()
	if err = lock.Rollback(); err != nil {
		t.Fatal(err)
	}
	// Fail the final archive insert after state and daily upserts. A sequence
	// records the attempt outside transaction rollback.
	exec(`CREATE SEQUENCE attempted; CREATE FUNCTION reject_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM nextval('attempted'); RAISE EXCEPTION 'test archive failure'; END $$; CREATE TRIGGER reject_snapshot BEFORE INSERT ON stats_hourly_snapshot FOR EACH ROW EXECUTE FUNCTION reject_snapshot(); INSERT INTO "sponsorTimes" SELECT 'new-video','new-user',"timeSubmitted",service,0,1,20,0,60,category FROM "sponsorTimes" LIMIT 1`)
	stop = startRefresh(t, db)
	awaitStatistics(t, func() bool {
		var attempted bool
		if err := db.QueryRow(`SELECT is_called FROM attempted`).Scan(&attempted); err != nil {
			t.Fatal(err)
		}
		return attempted
	})
	stop()
	got, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(got, published) {
		t.Fatal("refresh replaced the previously published file", err)
	}
	if err = os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if archive := getJSON(t, mux, "/stats/api/overview", 200); !reflect.DeepEqual(doc, archive) {
		t.Fatal("archive transaction was partially persisted")
	}
	files, err := os.ReadDir(filepath.Dir(path))
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range files {
		if strings.HasPrefix(f.Name(), ".statistics-") {
			t.Fatalf("staging file left after failure: %s", f.Name())
		}
	}
}
