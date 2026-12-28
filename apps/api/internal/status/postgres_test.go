package status

import (
	"bsb/goapi/internal/status/metrics"
	"encoding/json"
	"net/http"
	"os"
	"testing"
)

func TestPostgresIntegration(t *testing.T) {
	dsn := os.Getenv("STATUS_TEST_POSTGRES_DSN")
	if dsn == "" {
		t.Skip("requires STATUS_TEST_POSTGRES_DSN")
	}
	db, err := metrics.OpenPostgres(dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	if _, err := db.Exec("CREATE TEMP TABLE config(key TEXT PRIMARY KEY,value TEXT); INSERT INTO config VALUES ('version','42')"); err != nil {
		t.Fatal(err)
	}
	cfg := object{"postgres": object{"maxActiveRequests": 0}}
	mux := http.NewServeMux()
	Register(mux, db, db, true, cfg)
	if r := request(mux, "/api/status/db"); r.Body.String() != "42" {
		t.Fatal(r.Body.String())
	}
	r := request(mux, "/api/status/postgresStats")
	var stats object
	if err := json.Unmarshal(r.Body.Bytes(), &stats); err != nil || section(stats, "pool")["total"] != float64(1) {
		t.Fatalf("stats=%v err=%v", stats, err)
	}
	if r := request(mux, "/api/ready"); r.Code != 200 {
		t.Fatal(r)
	}
	// Exercise the same shared pool from outside a status request.
	var ignored any
	stmt, err := db.Prepare("SELECT pg_sleep(0.04)")
	if err != nil {
		t.Fatal(err)
	}
	if err := stmt.QueryRow().Scan(&ignored); err != nil {
		t.Fatal(err)
	}
	stmt.Close()
	if _, err := db.Exec("SELECT missing_status_test_column"); err == nil {
		t.Fatal("expected query error")
	}
	traffic := metrics.PostgresSnapshot(db)
	if traffic.ReadMS <= 1 || traffic.WriteMS <= 0 || traffic.FailedMS <= 0 {
		t.Fatal(traffic)
	}
	cfg["maxResponseTime"] = 1
	if r := request(mux, "/api/ready"); r.Code != 500 {
		t.Fatal("expected slow query to affect readiness")
	}
	delete(cfg, "maxResponseTime")
	replica, err := metrics.OpenPostgres(dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer replica.Close()
	metrics.IncludeReplica(db, replica)
	if err := replica.QueryRow("SELECT pg_sleep(0.05)").Scan(&ignored); err != nil {
		t.Fatal(err)
	}
	cfg["maxResponseTime"] = 25
	if r := request(mux, "/api/ready"); r.Code != 500 {
		t.Fatal("expected slow replica to affect readiness")
	}
	delete(cfg, "maxResponseTime")
	metrics.IncludeReplica(db, nil)
	db.SetMaxOpenConns(3)
	conn, err := db.Conn(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	section(cfg, "postgres")["maxActiveRequests"] = 1
	if r := request(mux, "/api/ready"); r.Code != 500 {
		t.Fatal("expected pool saturation", r)
	}
}
