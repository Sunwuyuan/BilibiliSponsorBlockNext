package mutations

import (
	"context"
	"database/sql"
	"fmt"
	"net/http"
	"os"
	"testing"
	"time"

	"bsb/goapi/internal/storage"
	"github.com/lib/pq"
)

func TestPostgresModeration(t *testing.T) {
	host := os.Getenv("MUTATIONS_TEST_POSTGRES_HOST")
	if host == "" {
		t.Skip("set MUTATIONS_TEST_POSTGRES_HOST for a disposable PostgreSQL server")
	}
	name := fmt.Sprintf("mutations_test_%d", time.Now().UnixNano())
	pg := map[string]any{"enabled": true, "host": host, "user": "postgres", "db": name}
	config := map[string]any{"postgres": pg, "schemaFolder": "../../../api/databases", "adminUserID": testAdmin}
	admin, err := sql.Open("postgres", fmt.Sprintf("host=%s dbname=postgres user=postgres sslmode=disable", host))
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close()
	defer func() {
		if _, err := admin.Exec(`DROP DATABASE IF EXISTS ` + pq.QuoteIdentifier(name)); err != nil {
			t.Error(err)
		}
	}()
	db, private, postgres, err := storage.Open(context.Background(), config)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	defer private.Close()
	mux := http.NewServeMux()
	Register(mux, db, private, postgres, config)
	post(t, mux, "/api/addUserAsVIP?userID="+publicID("vip")+"&adminUserID=test&enabled=true", "", 200)
	post(t, mux, "/api/warnUser", `{"issuerUserID":"vip","userID":"target","reason":"example"}`, 200)
	post(t, mux, "/api/warnUser", `{"issuerUserID":"vip","userID":"target","reason":"example"}`, 409)
	post(t, mux, "/api/setUsername?userID=target&username=public-name", "", 200)
	post(t, mux, "/api/feature", `{"adminUserID":"vip","userID":"target","feature":1}`, 200)
	post(t, mux, "/api/addUserAsTempVIP?adminUserID=vip&userID=target", "", 200)
	post(t, mux, "/api/shadowBanUser?adminUserID=vip&userID=target&category=sponsor", "", 200)
	post(t, mux, "/api/segmentShift", `{"userID":"vip","videoID":"video","cid":"23","startTime":"1","endTime":2}`, 200)
	post(t, mux, "/api/purgeAllSegments", `{"userID":"vip","videoID":"video"}`, 200)
	post(t, mux, "/api/clearCache?userID=vip&videoID=video", "", 200)
	for _, table := range []string{"userNameLogs", "tempVipLog"} {
		var n int
		if err := private.QueryRow(`SELECT COUNT(*) FROM ` + pq.QuoteIdentifier(table)).Scan(&n); err != nil || n != 1 {
			t.Fatalf("private %s rows %d err %v", table, n, err)
		}
	}
}
