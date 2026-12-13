package jobs

import (
	"archive/zip"
	"context"
	"database/sql"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	_ "github.com/mattn/go-sqlite3"
)

func database(t *testing.T) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite3", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { db.Close() })
	return db
}
func exec(t *testing.T, db *sql.DB, q string) {
	t.Helper()
	if _, err := db.Exec(q); err != nil {
		t.Fatal(err)
	}
}
func scalar(t *testing.T, db *sql.DB, q string) string {
	t.Helper()
	var s string
	if err := db.QueryRow(q).Scan(&s); err != nil {
		t.Fatal(err)
	}
	return s
}

func TestLifecycle(t *testing.T) {
	db := database(t)
	exec(t, db, `CREATE TABLE config(key TEXT PRIMARY KEY,value TEXT)`)
	for _, cfg := range []object{{"mode": "mirror"}, {"mode": "community-mirror"}, {"mode": "test"}, {"mode": "production", "readOnly": true}} {
		cfg["crons"] = object{"enabled": true}
		Start(context.Background(), db, nil, false, cfg)()
	}
	if scalar(t, db, "SELECT COUNT(*) FROM config") != "0" {
		t.Fatal("unexpected heartbeat")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	wait := Start(ctx, db, nil, false, object{"mode": "production"})
	for scalar(t, db, "SELECT COUNT(*) FROM config") == "0" {
		if ctx.Err() != nil {
			t.Fatal("missing initial heartbeat")
		}
		time.Sleep(time.Millisecond)
	}
	cancel()
	wait()
}

func TestSchedule(t *testing.T) {
	s, err := parseSchedule("0 */5 5 1 * 0")
	if err != nil {
		t.Fatal(err)
	}
	for day, want := range map[int]bool{1: true, 6: true, 7: false} {
		if got := s.matches(time.Date(2026, 12, day, 5, 10, 0, 0, time.UTC)); got != want {
			t.Fatalf("day %d: %v", day, got)
		}
	}
	for _, expr := range []string{"", "* 30 * * *", "*/0 * * * *"} {
		if _, err = parseSchedule(expr); err == nil {
			t.Fatal(expr)
		}
	}
}

func TestLegacyArchiveConfigStaysIdle(t *testing.T) {
	db := database(t)
	exec(t, db, `CREATE TABLE config(key TEXT PRIMARY KEY,value TEXT); CREATE TABLE "sponsorTimes" (`+archiveColumns+`); CREATE TABLE "archivedSponsorTimes" (`+archiveColumns+`); INSERT INTO "sponsorTimes" (votes,"timeSubmitted") VALUES (-3,1)`)
	ctx, cancel := context.WithCancel(t.Context())
	wait := Start(ctx, db, nil, false, object{"mode": "production", "crons": object{"enabled": true, "downvoteSegmentArchive": object{"schedule": "* * * * * *", "timeThresholdInDays": 0, "voteThreshold": 0}}})
	defer func() { cancel(); wait() }()
	// Cross two scheduler ticks so a configured per-second archive would have executed.
	time.Sleep(time.Until(time.Now().Truncate(time.Second).Add(2 * time.Second)))
	if scalar(t, db, `SELECT count(*) FROM config WHERE key='mirrorHeartbeat'`) != "1" || scalar(t, db, `SELECT count(*) FROM "sponsorTimes"`) != "1" || scalar(t, db, `SELECT count(*) FROM "archivedSponsorTimes"`) != "0" {
		t.Fatal("expected live scheduler to leave the eligible segment in sponsorTimes")
	}
}

func TestArchiveRollback(t *testing.T) {
	db := database(t)
	exec(t, db, `CREATE TABLE "sponsorTimes" (`+archiveColumns+`); CREATE TABLE "archivedSponsorTimes" (`+archiveColumns+`); INSERT INTO "sponsorTimes" (votes,"timeSubmitted") VALUES (-3,10),(-1,20),(-3,30); CREATE TRIGGER block BEFORE DELETE ON "sponsorTimes" BEGIN SELECT RAISE(ABORT,'blocked'); END;`)
	ctx := context.Background()
	if err := archive(ctx, db, false, -1, 30); err == nil {
		t.Fatal("expected rollback")
	}
	if scalar(t, db, `SELECT COUNT(*) FROM "archivedSponsorTimes"`) != "0" {
		t.Fatal("partial archive")
	}
	exec(t, db, "DROP TRIGGER block")
	if err := archive(ctx, db, false, -1, 30); err != nil {
		t.Fatal(err)
	}
	if scalar(t, db, `SELECT COUNT(*) FROM "sponsorTimes"`) != "2" {
		t.Fatal("threshold mismatch")
	}
}

func TestDump(t *testing.T) {
	db := database(t)
	exec(t, db, `CREATE TABLE sample(a TEXT,b TEXT); INSERT INTO sample VALUES ('',NULL),('a,b','"')`)
	dir := t.TempDir()
	cfg := object{"tables": []any{object{"name": "sample"}}, "appExportPath": dir}
	ctx := context.Background()
	if err := dumpDatabase(ctx, db, false, cfg); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "database.zip")
	original, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	z, err := zip.OpenReader(path)
	if err != nil {
		t.Fatal(err)
	}
	defer z.Close()
	r, err := z.Open("sample.csv")
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	data, err := io.ReadAll(r)
	if err != nil || string(data) != "a,b\n\"\",\n\"a,b\",\"\"\"\"\n" {
		t.Fatalf("%q %v", data, err)
	}
	cfg["tables"] = append(cfg["tables"].([]any), object{"name": "absent"})
	if err = dumpDatabase(ctx, db, false, cfg); err == nil {
		t.Fatal("expected failed dump")
	}
	after, err := os.ReadFile(path)
	if err != nil || string(original) != string(after) {
		t.Fatal("previous dump overwritten")
	}
}

func TestRefresh(t *testing.T) {
	db := database(t)
	exec(t, db, `CREATE TABLE videoInfo(videoID,cid,channelID,title,part,partTitile,published,UNIQUE(videoID,cid)); CREATE TABLE portVideo(UUID,bvID,biliDuration,cid,hidden); CREATE TABLE sponsorTimes(UUID,videoID,videoDuration,actionType,cid,hidden); INSERT INTO portVideo VALUES ('p','bv',20,NULL,0); INSERT INTO sponsorTimes VALUES ('s','bv',20,'skip','',0),('f','bv',20,'full','',0),('u','bv',10,'skip','old',1);`)
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("bvid") != "bv" {
			t.Error("wrong video ID")
		}
		io.WriteString(w, `{"code":0,"data":{"pages":[{"cid":123,"duration":10}]}}`)
	}))
	defer api.Close()
	if err := refreshCID(context.Background(), db, false, object{"bilibiliApiURL": api.URL}); err != nil {
		t.Fatal(err)
	}
	if scalar(t, db, `SELECT COUNT(*) FROM videoInfo`) != "1" || scalar(t, db, `SELECT hidden FROM portVideo`) != "2" || scalar(t, db, `SELECT COUNT(*) FROM sponsorTimes WHERE cid='123' AND hidden=1`) != "1" || scalar(t, db, `SELECT cid FROM sponsorTimes WHERE UUID='u'`) != "old" {
		t.Fatal("incorrect CID updates")
	}
	pages := []videoPage{{CID: 1, Duration: 10}, {CID: 2, Duration: 12}}
	for d, want := range map[float64]string{10: "1", 11: "", 14: ""} {
		got, _ := match(pages, d, "", false)
		if got != want {
			t.Errorf("duration %v: %q", d, got)
		}
	}
}

func TestLookupCancellation(t *testing.T) {
	entered := make(chan struct{})
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { close(entered); <-r.Context().Done() }))
	defer api.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { _, err := lookup(ctx, api.Client(), object{"bilibiliApiURL": api.URL}, "bv"); done <- err }()
	<-entered
	cancel()
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}

func TestUpload(t *testing.T) {
	path := filepath.Join(t.TempDir(), "sample")
	if err := os.WriteFile(path, []byte("abc"), 0600); err != nil {
		t.Fatal(err)
	}
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		payload, err := io.ReadAll(r.Body)
		if err != nil || string(payload) != "abc" || r.URL.EscapedPath() != "/bucket/a%20b/database.zip" || r.Method != "PUT" || !strings.HasPrefix(r.Header.Get("Authorization"), "AWS4-HMAC-SHA256 Credential=access/") || r.Header.Get("x-amz-content-sha256") != "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" {
			t.Error("unexpected S3 request")
		}
	}))
	defer api.Close()
	if err := uploadDump(context.Background(), path, object{"endpoint": api.URL, "bucket": "bucket", "region": "auto", "accessKeyId": "access", "secretAccessKey": "secret", "path": "a b"}); err != nil {
		t.Fatal(err)
	}
}
