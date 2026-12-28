package cid

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	_ "github.com/lib/pq"
	_ "github.com/mattn/go-sqlite3"
)

func TestMigrationAndReport(t *testing.T) {
	directory := t.TempDir()
	db, err := sql.Open("sqlite3", filepath.Join(directory, "main.db")+"?_txlock=immediate")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	if _, err = db.Exec("ATTACH DATABASE ? AS privateDB", filepath.Join(directory, "private.db")); err != nil {
		t.Fatal(err)
	}
	testMigrationAndReport(t, db, false, directory)
}

func TestPostgresMigrationAndReport(t *testing.T) {
	dsn := os.Getenv("CID_TEST_EMPTY_POSTGRES_DSN")
	if dsn == "" {
		t.Skip("requires an empty PostgreSQL test database")
	}
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Exec(`CREATE SCHEMA private`); err != nil {
		t.Fatal(err)
	}
	testMigrationAndReport(t, db, true, t.TempDir())
}

func testMigrationAndReport(t *testing.T, db *sql.DB, postgres bool, directory string) {
	ctx := context.Background()
	var err error
	private := "privateDB"
	if postgres {
		private = "private"
	}
	const video = "BV1234567890"
	create := `CREATE TABLE "vipUsers" ("userID" TEXT); CREATE TABLE "sponsorTimes" ("UUID" TEXT PRIMARY KEY,"videoID" TEXT,cid TEXT,"startTime" REAL,"endTime" REAL,category TEXT,"actionType" TEXT,"videoDuration" REAL,"timeSubmitted" INTEGER,service TEXT,hidden INTEGER,"shadowHidden" INTEGER,votes INTEGER,"portUUID" TEXT,"ytbID" TEXT,"userID" TEXT);
 CREATE TABLE ` + private + `."sponsorTimes" ("videoID" TEXT,cid TEXT,"hashedIP" TEXT,"timeSubmitted" INTEGER,service TEXT);
 CREATE TABLE "cidMigrationLog" (id TEXT PRIMARY KEY,"videoID" TEXT,"oldCid" TEXT,"newCid" TEXT,"migratedAt" INTEGER,duration REAL,algorithm TEXT,evidence TEXT,segments TEXT);
 INSERT INTO "sponsorTimes" VALUES ('one','BV1234567890','123',60,120,'sponsor','skip',240,100,'YouTube',0,0,2,NULL,NULL,'user'), ('two','BV1234567890','123',150,180,'sponsor','skip',240,100,'YouTube',0,0,2,NULL,NULL,'user');
 INSERT INTO ` + private + `."sponsorTimes" VALUES ('BV1234567890','123','private',100,'YouTube');`
	if _, err = db.Exec(create); err != nil {
		t.Fatal(err)
	}
	hashed := "secret"
	for i := 0; i < 5000; i++ {
		hashed = fmt.Sprintf("%x", sha256.Sum256([]byte(hashed)))
	}
	if _, err = db.Exec(`INSERT INTO "vipUsers" VALUES ($1)`, hashed); err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	Register(mux, db, nil, postgres, map[string]any{"cidReplacement": map[string]any{"cacheDirectory": directory}})
	const query = "?videoID=" + video + "&oldCid=123&newCid=456"
	request := func(method, credential, query string, want int) string {
		t.Helper()
		r := httptest.NewRequest(method, "/api/cidReplacement"+query, nil)
		if credential != "" {
			r.Header.Set("Authorization", "Bearer "+credential)
		}
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s returned %d: %s", method, w.Code, w.Body.String())
		}
		if method == "GET" && w.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("missing no-store")
		}
		return w.Body.String()
	}
	request("GET", "", query, 403)
	request("GET", hashed, query, 403)
	request("GET", "secret", query+"&userID=secret", 400)
	request("GET", "secret", query, 404)
	request("POST", "secret", query, 400)
	expiry := time.Now().Add(time.Hour)
	cache := fmt.Sprintf(`{"expiresAt":%d,"value":{"videoID":%q,"oldCid":"123","newCid":"456","status":"rejected","algorithm":%q}}`, expiry.UnixMilli(), video, algorithm)
	name := filepath.Join(directory, fmt.Sprintf("%x.json", sha256.Sum256([]byte("cidMigration.result."+algorithm+"."+video+".123.456"))))
	if err = os.WriteFile(name, []byte(cache), 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.Chtimes(name, expiry, expiry); err != nil {
		t.Fatal(err)
	}
	request("GET", "secret", query, 200)
	snapshot, err := candidates(ctx, db, video, "123", "456", false)
	if err != nil {
		t.Fatal(err)
	}
	m := migration{ID: "m1", Video: video, Old: "123", Next: "456", At: 1000, Duration: 240, Evidence: json.RawMessage(`{"segmentChecks":[{"status":"accepted"},{"status":"rejected"}]}`), Selected: []migratedSegment{{"one", "123", 60, 120, "sponsor", "skip", 240, 100}}}
	calls := 0
	lost := errors.New("expired")
	err = commitMigration(ctx, db, postgres, m, snapshot, func(context.Context) error {
		calls++
		if calls == 2 {
			return lost
		}
		return nil
	})
	if !errors.Is(err, lost) {
		t.Fatalf("expected lease failure: %v", err)
	}
	count := func(query string, want int) {
		t.Helper()
		var n int
		if err := db.QueryRow(query).Scan(&n); err != nil || n != want {
			t.Fatalf("%s yielded %d: %v", query, n, err)
		}
	}
	count(`SELECT count(*) FROM "sponsorTimes" WHERE cid='123'`, 2)
	count(`SELECT count(*) FROM "cidMigrationLog"`, 0)
	count(`SELECT count(*) FROM `+private+`."sponsorTimes"`, 1)
	owned := func(context.Context) error { return nil }
	if err = commitMigration(ctx, db, postgres, m, snapshot, owned); err != nil {
		t.Fatal(err)
	}
	count(`SELECT count(*) FROM "sponsorTimes" WHERE cid='456'`, 1)
	count(`SELECT count(*) FROM `+private+`."sponsorTimes"`, 2)
	if !strings.Contains(request("GET", "secret", query, 200), "segments_partially_migrated") {
		t.Fatal("committed report should take precedence over cached result")
	}
	if err = commitMigration(ctx, db, postgres, m, snapshot, owned); err == nil {
		t.Fatal("accepted stale snapshot")
	}
	snapshot, err = candidates(ctx, db, video, "456", "789", false)
	if err != nil {
		t.Fatal(err)
	}
	load := func(_ context.Context, id string) (Fingerprint, error) {
		seed := uint32(0)
		if id == "123" {
			seed = 99
		}
		return synthetic(seed, 240, 4, id), nil
	}
	selected, checks, err := selectSegments(ctx, db, video, "456", "789", 240, snapshot, load, nil)
	if err != nil || len(selected) != 0 || len(checks) != 1 || !strings.HasPrefix(checks[0].Reason, "origin_") {
		t.Fatalf("successive replacement failed to enforce original preview: selected=%v checks=%v err=%v", selected, checks, err)
	}
}
