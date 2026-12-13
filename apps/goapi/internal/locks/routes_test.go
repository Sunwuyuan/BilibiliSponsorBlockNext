package locks

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"testing"

	_ "github.com/lib/pq"
	_ "github.com/mattn/go-sqlite3"
)

func TestLockRoutes(t *testing.T) {
	t.Run("sqlite", func(t *testing.T) { testRoutes(t, "sqlite3", ":memory:") })
	t.Run("postgres", func(t *testing.T) {
		dsn := os.Getenv("LOCKS_TEST_POSTGRES_DSN")
		if dsn == "" {
			t.Skip("set LOCKS_TEST_POSTGRES_DSN to run PostgreSQL coverage")
		}
		testRoutes(t, "postgres", dsn)
	})
}

func testRoutes(t *testing.T, driver, dsn string) {
	db, err := sql.Open(driver, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	const user = "2f327ef967ade1ebf4319163f7debbda9cc17bb0c8c834b00b30ca1cf1c256ee"
	_, err = db.Exec(`CREATE TEMP TABLE "lockCategories" ("videoID" TEXT,"userID" TEXT,"hashedVideoID" TEXT,category TEXT,"actionType" TEXT,reason TEXT,service TEXT,cid TEXT DEFAULT '');
 CREATE TEMP TABLE "vipUsers" ("userID" TEXT); CREATE TEMP TABLE "userNames" ("userID" TEXT,"userName" TEXT);
 INSERT INTO "vipUsers" VALUES ('` + user + `'); INSERT INTO "userNames" VALUES ('` + user + `','VIP')`)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	Register(mux, db, nil, driver == "postgres", map[string]any{"maximumPrefix": 8, "categories": map[string]any{"sponsor": map[string]any{"enabled": true, "actions": []string{"skip", "mute", "full"}}, "intro": map[string]any{"enabled": true, "actions": []string{"skip"}}}})
	request := func(method, path, body string, code int, expected string) {
		t.Helper()
		r := httptest.NewRequest(method, "/api/"+path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		if w.Code != code {
			t.Fatalf("%s %s: status %d, body %q", method, path, w.Code, w.Body.String())
		}
		if expected == "" {
			return
		}
		var got, want any
		if json.Unmarshal([]byte(expected), &want) != nil {
			if w.Body.String() != expected {
				t.Errorf("got %q, want %q", w.Body.String(), expected)
			}
			return
		}
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || !reflect.DeepEqual(want, got) {
			t.Errorf("%s %s got %s, want %s", method, path, w.Body.String(), expected)
		}
	}
	const path = "lockCategories"
	const body = `{"userID":"test","videoID":"abc","categories":["sponsor","disabled"],"actionTypes":["skip"],"reason":"global"}`
	for _, method := range []string{"POST", "DELETE"} {
		request(method, path, `{}`, 400, `{"message":"Bad Format"}`)
		request(method, path, strings.Replace(body, "test", "other", 1), 403, `{"message":"Must be a VIP to lock videos."}`)
	}
	request("GET", path+"?videoID=abc", "", 404, "Not Found")
	request("GET", path+"/abc", "", 400, "Hash prefix does not match format requirements.")
	request("GET", path+"/abcdefabc", "", 400, "Hash prefix does not match format requirements.")
	request("GET", path+"/abcd?page=0", "", 400, "Invalid pagination parameters.")
	request("GET", "lockReason?actionTypes=null&categories=abc", "", 400, "No videoID provided, actionTypes parameter does not match format requirements, Categories parameter does not match format requirements.")
	const response = `{"submitted":["sponsor"],"submittedValues":[{"category":"sponsor","actionType":"skip"}]}`
	request("POST", path, body, 200, response)
	request("POST", path, strings.Replace(body, "global", "", 1), 200, response)
	request("GET", path+"?videoID=abc", "", 200, `{"reason":"global","categories":["sponsor"],"actionTypes":["skip","mute"]}`)
	request("GET", "lockReason?videoID=abc&category=intro&category=sponsor&category=disabled", "", 200, `[{"category":"intro","locked":0,"reason":"","userID":"","userName":""},{"category":"sponsor","locked":1,"reason":"global","userID":"`+user+`","userName":"VIP"}]`)
	request("GET", "lockReason?videoID=abc&category%5B%5D=sponsor&actionType%5B%5D=full", "", 200, `[{"category":"sponsor","locked":0,"reason":"","userID":"","userName":""}]`)
	_, err = db.Exec(`INSERT INTO "lockCategories" ("videoID",category,"actionType",reason,service,cid) VALUES ('abc','sponsor','skip','part','YouTube','1'),('abc','sponsor','full','full','YouTube','')`)
	if err != nil {
		t.Fatal(err)
	}
	request("POST", path, strings.Replace(body, "global", "changed", 1), 200, response)
	var part string
	if err := db.QueryRow(`SELECT reason FROM "lockCategories" WHERE cid='1'`).Scan(&part); err != nil || part != "part" {
		t.Fatalf("part lock %q, err %v", part, err)
	}
	request("GET", path+"/BA78?pageSize=1", "", 200, `{"items":[{"videoID":"abc","hash":"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad","categories":["sponsor"],"reason":"changed"}],"pagination":{"page":1,"pageSize":1,"total":1,"pages":1}}`)
	request("DELETE", path, `{"videoID":"abc","userID":"test","categories":["sponsor"]}`, 200, `{"message":"Removed lock categories entries for video abc"}`)
	request("GET", path+"?videoID=abc", "", 404, "Not Found")
	request("GET", path+"?videoID=abc&actionType=full", "", 200, `{"reason":"full","categories":["sponsor"],"actionTypes":["full"]}`)
}
