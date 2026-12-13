//go:build cgo

package status

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"path/filepath"
	"testing"

	_ "github.com/mattn/go-sqlite3"
)

func TestSQLiteStatusReadyAndHeartbeat(t *testing.T) {
	dir := t.TempDir()
	db, err := sql.Open("sqlite3", filepath.Join(dir, "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	if _, err := db.Exec("ATTACH DATABASE ? AS privateDB", filepath.Join(dir, "private.db")); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("CREATE TABLE config(key TEXT PRIMARY KEY,value TEXT);INSERT INTO config VALUES ('version','31'),('mirrorHeartbeat','1000')"); err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	Register(mux, db, db, false, object{"mode": "test"})
	if r := request(mux, "/api/ready"); r.Code != 200 {
		t.Fatal(r)
	}
	if r := request(mux, "/api/status/db"); r.Body.String() != "31" {
		t.Fatal(r)
	}
	var caps object
	if err := json.Unmarshal(request(mux, "/api/capabilities").Body.Bytes(), &caps); err != nil {
		t.Fatal(err)
	}
	heartbeat := section(caps, "heartbeat")
	if heartbeat["updatedAt"] != "1970-01-01T00:00:01.000Z" || heartbeat["stale"] != true {
		t.Fatal(heartbeat)
	}
	s := service{public: database{db: db}}
	cfg := object{"redis": object{"enabled": true}, "cidReplacement": object{"enabled": true}}
	capMux := http.NewServeMux()
	Register(capMux, db, db, false, cfg)
	reporting := func() bool {
		var v object
		if err := json.Unmarshal(request(capMux, "/api/capabilities").Body.Bytes(), &v); err != nil {
			t.Fatal(err)
		}
		return section(v, "cidReplacement")["reporting"] == true
	}
	if reporting() {
		t.Fatal("advertised missing POST route")
	}
	capMux.HandleFunc("POST /api/cidReplacement", func(http.ResponseWriter, *http.Request) {})
	if !reporting() {
		t.Fatal("missing registered reporting capability")
	}
	if !s.sqliteAtomic(t.Context()) {
		t.Fatal("expected atomic batch support")
	}
	if _, err := db.Exec("PRAGMA journal_mode=WAL"); err != nil {
		t.Fatal(err)
	}
	if s.sqliteAtomic(t.Context()) {
		t.Fatal("unexpected atomic batch support in WAL mode")
	}
	if reporting() {
		t.Fatal("advertised WAL storage")
	}
}
