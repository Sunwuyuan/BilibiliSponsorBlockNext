package storage

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/lib/pq"
)

const fixtures = "../../../api/databases"

func value(t *testing.T, db *sql.DB, query string) string {
	t.Helper()
	var result string
	if err := db.QueryRow(query).Scan(&result); err != nil {
		t.Fatal(err)
	}
	return result
}

func opened(t *testing.T, c map[string]any, pg bool) (*sql.DB, *sql.DB) {
	t.Helper()
	public, private, postgres, err := Open(context.Background(), c)
	if err != nil {
		t.Fatal(err)
	}
	if pg != postgres {
		t.Fatal("unexpected driver")
	}
	t.Cleanup(func() { public.Close(); private.Close() })
	return public, private
}

func TestSQLiteMemory(t *testing.T) {
	c := map[string]any{"db": ":memory:", "privateDB": ":memory:", "schemaFolder": fixtures}
	public, private := opened(t, c, false)
	if value(t, public, `SELECT value FROM config WHERE key='version'`) != "45" || value(t, private, `SELECT value FROM config WHERE key='version'`) != "17" {
		t.Fatal("unexpected schema versions")
	}
	if _, err := private.Exec(`INSERT INTO config VALUES('attached','visible')`); err != nil {
		t.Fatal(err)
	}
	if value(t, public, `SELECT value FROM privateDB.config WHERE key='attached'`) != "visible" {
		t.Fatal("attachment does not share private DB")
	}
	if value(t, public, `SELECT 'video' REGEXP '^vid'`) != "1" || value(t, private, `SELECT sha256('vid')`) != "1ff838dc6ca9680d88455341118157d59a055fe6d0e3870f9c002847bebe4663" {
		t.Fatal("SQLite functions")
	}
}

func TestSQLiteUpgradeRestartAndReadOnly(t *testing.T) {
	dir := t.TempDir()
	c := map[string]any{"schemaFolder": fixtures, "db": filepath.Join(dir, "db ?#.sqlite"), "privateDB": filepath.Join(dir, "private.sqlite")}
	public, private := opened(t, c, false)
	if _, err := private.Exec(`DROP TABLE segment_daily_stats; UPDATE config SET value='15' WHERE key='version'; INSERT INTO votes (UUID,userID,hashedIP,type) VALUES ('v','u','h',1)`); err != nil {
		t.Fatal(err)
	}
	public.Close()
	private.Close()
	c["createDatabaseIfNotExist"] = false
	for range 2 {
		public, private = opened(t, c, false)
		if value(t, private, `SELECT value FROM config WHERE key='version'`) != "17" || value(t, private, `SELECT count(*) FROM votes WHERE UUID='v'`) != "1" {
			t.Fatal("upgrade lost data")
		}
		public.Close()
		private.Close()
	}
	c["readOnly"] = true
	public, private = opened(t, c, false)
	for _, check := range []struct {
		db    *sql.DB
		table string
	}{{public, "config"}, {public, "privateDB.config"}, {private, "config"}} {
		if _, err := check.db.Exec("INSERT INTO " + check.table + " VALUES ('x','x')"); err == nil {
			t.Fatal("read-only write succeeded")
		}
	}
}

func TestSQLiteInitializationFailure(t *testing.T) {
	dir := t.TempDir()
	c := map[string]any{"schemaFolder": dir, "dbSchema": filepath.Join(fixtures, "_sponsorTimes.db.sql"), "db": filepath.Join(dir, "public"), "privateDB": filepath.Join(dir, "private")}
	p, s, _, err := Open(context.Background(), c)
	if p != nil || s != nil || err == nil {
		t.Fatal("missing migration accepted")
	}
	db, err := sql.Open("sqlite3", c["db"].(string))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if value(t, db, "SELECT count(*) FROM sqlite_master") != "0" {
		t.Fatal("failed schema initialization committed changes")
	}
	c["privateDB"] = c["db"]
	if _, _, _, err := Open(context.Background(), c); err == nil {
		t.Fatal("shared DB path accepted")
	}
}

func TestSQLiteConcurrentStartup(t *testing.T) {
	dir := t.TempDir()
	cfg := map[string]any{"schemaFolder": fixtures, "db": filepath.Join(dir, "public"), "privateDB": filepath.Join(dir, "private")}
	results := make(chan error, 4)
	for range cap(results) {
		go func() {
			public, private, _, err := Open(context.Background(), cfg)
			if err == nil {
				public.Close()
				private.Close()
			}
			results <- err
		}()
	}
	for range cap(results) {
		if err := <-results; err != nil {
			t.Error(err)
		}
	}
}

func TestOpenDoesNotCreateMissingFiles(t *testing.T) {
	dir := t.TempDir()
	cfg := map[string]any{"schemaFolder": fixtures, "db": filepath.Join(dir, "public"), "privateDB": filepath.Join(dir, "private"), "createDatabaseIfNotExist": false}
	for _, readOnly := range []bool{true, false} {
		cfg["readOnly"] = readOnly
		if _, _, _, err := Open(context.Background(), cfg); err == nil {
			t.Fatal("missing files accepted")
		}
	}
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
		t.Fatalf("unexpected files %v, error %v", entries, err)
	}
}

func TestPostgresUpgradeIsolationAndCutover(t *testing.T) {
	port := os.Getenv("GOAPI_TEST_POSTGRES_PORT")
	if port == "" {
		t.Skip("set GOAPI_TEST_POSTGRES_PORT for a disposable local PostgreSQL server")
	}
	name := fmt.Sprintf("storage_test_%d", time.Now().UnixNano())
	pg := map[string]any{"enabled": true, "db": name, "host": "127.0.0.1", "port": port, "user": "postgres", "password": os.Getenv("GOAPI_TEST_POSTGRES_PASSWORD")}
	c := map[string]any{"schemaFolder": fixtures, "postgres": pg}
	admin, err := sql.Open("postgres", pgDSN(pg, "postgres", "public", false))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		defer admin.Close()
		if _, err := admin.Exec("DROP DATABASE IF EXISTS " + pq.QuoteIdentifier(name)); err != nil {
			t.Error(err)
		}
	})
	public, private := opened(t, c, true)
	if value(t, public, "SELECT current_schema()") != "public" || value(t, private, "SELECT current_schema()") != "private" {
		t.Fatal("schema isolation failed")
	}
	if _, err := private.Exec(`SELECT * FROM "vipUsers"`); err == nil {
		t.Fatal("private connection found public table")
	}
	if _, err := private.Exec(`DROP TABLE segment_daily_stats; UPDATE config SET value='15' WHERE key='version'; INSERT INTO votes ("UUID","userID","hashedIP",type) VALUES ('v','u','h',1)`); err != nil {
		t.Fatal(err)
	}
	public.Close()
	private.Close()
	public, private = opened(t, c, true)
	if value(t, private, `SELECT value FROM config WHERE key='version'`) != "17" || value(t, private, `SELECT count(*) FROM votes WHERE "UUID"='v'`) != "1" {
		t.Fatal("upgrade failed")
	}
	c["readOnly"] = true
	rop, ros := opened(t, c, true)
	for _, db := range []*sql.DB{rop, ros} {
		if _, err := db.Exec("INSERT INTO config VALUES ('x','x')"); err == nil {
			t.Fatal("read-only write succeeded")
		}
	}
	rop.Close()
	ros.Close()
	c["readOnly"] = false
	for _, mutation := range []string{`DELETE FROM private.config WHERE key='version'`, `DROP SCHEMA private CASCADE`, `CREATE SCHEMA private`} {
		if _, err := public.Exec(mutation); err != nil {
			t.Fatal(err)
		}
		if _, _, _, err := Open(context.Background(), c); err == nil {
			t.Fatal("accepted incomplete private schema")
		}
	}
}
