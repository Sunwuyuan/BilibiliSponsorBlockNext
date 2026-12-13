package ports

import (
	"database/sql"
	"encoding/json"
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

	shared "bsb/goapi/internal/cache"
	"bsb/goapi/internal/identity"
	"bsb/goapi/internal/status/metrics"
	"bsb/goapi/internal/storage"
)

type transport func(*http.Request) (*http.Response, error)

func (f transport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestBindingLifecycle(t *testing.T) {
	const video = "BV1xx411c7mD"
	const youtube = "01234567890"
	user := strings.Repeat("a", 64)
	dir := t.TempDir()
	cfg := map[string]any{"schemaFolder": "../../../api/databases", "db": filepath.Join(dir, "public.db"), "privateDB": filepath.Join(dir, "private.db"), "categoryList": []string{"sponsor"}, "categories": map[string]any{"sponsor": map[string]any{"enabled": true, "sponsorBlock": true, "actions": []string{"skip"}}}}
	if port := os.Getenv("PORTS_TEST_POSTGRES_PORT"); port != "" {
		name := fmt.Sprintf("ports_test_%d", time.Now().UnixNano())
		cfg["postgres"] = map[string]any{"enabled": true, "host": "127.0.0.1", "port": port, "user": "postgres", "db": name}
		adminURL := url.URL{Scheme: "postgres", User: url.User("postgres"), Host: "127.0.0.1:" + port, Path: "/postgres", RawQuery: "sslmode=disable"}
		admin, err := sql.Open("postgres", adminURL.String())
		if err != nil {
			t.Fatal(err)
		}
		defer admin.Close()
		if _, err := admin.Exec(`CREATE DATABASE ` + name); err != nil {
			t.Fatal(err)
		}
		defer func() {
			if _, err := admin.Exec(`DROP DATABASE ` + name); err != nil {
				t.Error(err)
			}
		}()
	}
	redisURL := os.Getenv("CACHE_TEST_REDIS_URL")
	if redisURL != "" {
		cfg["redis"] = map[string]any{"enabled": true, "url": redisURL, "useCompression": true}
	}
	db, priv, pg, err := storage.Open(t.Context(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	defer priv.Close()
	if _, err := db.Exec(`INSERT INTO "vipUsers" ("userID") VALUES ($1)`, user); err != nil {
		t.Fatal(err)
	}
	upstream := `[{"UUID":"upstream","category":"sponsor","actionType":"skip","segment":[1,3],"videoDuration":100,"votes":5,"description":""}]`
	duration := 100
	svc := newService(db, pg, cfg)
	svc.views.interval = 0
	svc.client = &http.Client{Transport: transport(func(r *http.Request) (*http.Response, error) {
		var body string
		switch r.URL.Host {
		case "api.bilibili.com":
			body = fmt.Sprintf(`{"code":0,"data":{"owner":{"mid":42},"pages":[{"cid":1,"duration":%d,"page":1},{"cid":2,"duration":100,"page":2}]}}`, duration)
		case "sponsor.ajay.app":
			if r.URL.Query().Get("categories") != `["sponsor"]` {
				return nil, fmt.Errorf("unexpected category filter")
			}
			body = upstream
		default:
			return nil, fmt.Errorf("unexpected URL %s", r.URL)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{}}, nil
	})}
	mux := http.NewServeMux()
	svc.register(mux)
	store, err := shared.New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	handler := store.Wrap(mux)
	actor := user
	request := func(method, path string, body params, code int) params {
		t.Helper()
		raw, _ := json.Marshal(body)
		r := httptest.NewRequest(method, path, strings.NewReader(string(raw)))
		r = r.WithContext(identity.WithFederationUser(r.Context(), actor))
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != code {
			t.Fatalf("%s %s = %d %s, want %d", method, path, w.Code, w.Body.String(), code)
		}
		out := params{}
		_ = json.Unmarshal(w.Body.Bytes(), &out)
		return out
	}
	post := func(body params, code int) params { t.Helper(); return request("POST", "/api/portVideo", body, code) }
	body := params{"bvID": video, "ytbID": youtube, "biliDuration": 100}
	post(body, 400)
	body["cid"] = 1
	body["biliDuration"] = 102
	post(body, 400)
	body["biliDuration"] = 101.999
	first := post(body, 200)
	id := text(first["UUID"])
	if len(id) != 65 || first["locked"] != true {
		t.Fatal(first)
	}
	dup := post(body, 200)
	if dup["UUID"] != id || dup["locked"] != float64(1) {
		t.Fatal(dup)
	}
	one := request("GET", "/api/portVideo?videoID="+video+"&cid=1", nil, 200)
	if one["votes"] != float64(1) {
		t.Fatal(one)
	}
	request("GET", "/api/portVideo?videoID="+video+"&cid=2", nil, 404)
	list := request("GET", "/api/portVideo/"+hash(video, 1)[:3]+"?page=1&pageSize=2", nil, 200)
	if len(list["items"].([]any)) != 1 {
		t.Fatal(list)
	}
	vote := params{"UUID": id, "bvID": video, "type": 0}
	request("POST", "/api/votePort", vote, 200)
	request("GET", "/api/portVideo?videoID="+video, nil, 404)
	vote["type"] = "0x14"
	request("POST", "/api/votePort", vote, 200)
	request("GET", "/api/portVideo?videoID="+video, nil, 200)
	actor = ""
	vote["userID"] = strings.Repeat("ordinary", 8)
	vote["type"] = 0
	request("POST", "/api/votePort", vote, 200)
	request("POST", "/api/votePort", vote, 200)
	var ordinaryVotes int
	if err := db.QueryRow(`SELECT votes FROM "portVideo" WHERE "UUID"=$1`, id).Scan(&ordinaryVotes); err != nil || ordinaryVotes != 0 {
		t.Fatalf("ordinary downvote %d: %v", ordinaryVotes, err)
	}
	vote["type"] = 20
	request("POST", "/api/votePort", vote, 200)
	delete(vote, "userID")
	actor = user
	if redisURL != "" {
		actor = strings.Repeat("b", 64)
		key := "vip.temp." + actor
		if err := store.Set(t.Context(), key, []byte("42"), time.Minute); err != nil {
			t.Fatal(err)
		}
		vote["type"] = 0
		request("POST", "/api/votePort", vote, 200)
		request("GET", "/api/portVideo?videoID="+video, nil, 404)
		vote["type"] = 20
		request("POST", "/api/votePort", vote, 200)
		request("GET", "/api/portVideo?videoID="+video, nil, 200)
		actor = user
	}
	check := func(query string, expected int) {
		t.Helper()
		var n int
		if pg {
			query = strings.ReplaceAll(query, "privateDB.", "private.")
		}
		if err := db.QueryRow(query).Scan(&n); err != nil || n != expected {
			t.Fatalf("%s got %d, %v; want %d", query, n, err, expected)
		}
	}
	check(`SELECT COUNT(*) FROM privateDB."portVideo"`, 1)
	if redisURL != "" {
		stats := metrics.RedisSnapshot()
		if stats.Active != 0 || stats.Writes != 0 || stats.WriteMS <= 0 || stats.ReadMS <= 0 {
			t.Fatalf("unexpected Redis metrics after port requests: %+v", stats)
		}
	}
	check(`SELECT COUNT(*) FROM privateDB."sponsorTimes"`, 1)
	check(`SELECT COUNT(*) FROM "videoInfo"`, 2)
	check(`SELECT COUNT(*) FROM "sponsorTimes" WHERE hidden=0 AND votes=0 AND locked=1`, 1)
	refresh := params{"UUID": id, "videoID": video}
	upstream = `[{"UUID":"second","category":"sponsor","actionType":"skip","segment":[5,8],"videoDuration":100,"votes":6,"description":""}]`
	request("POST", "/api/updatePortedSegments", refresh, 200)
	check(`SELECT COUNT(*) FROM "sponsorTimes" WHERE hidden=2`, 1)
	check(`SELECT COUNT(*) FROM "sponsorTimes" WHERE votes=6 AND hidden=0`, 1)
	check(`SELECT COUNT(*) FROM privateDB."sponsorTimes"`, 2)
	duration = 105
	if redisURL != "" {
		request("POST", "/api/updatePortedSegments", refresh, 429)
		if err := store.Invalidate(t.Context(), "updatePortSegment:"+video); err != nil {
			t.Fatal(err)
		}
	}
	request("POST", "/api/updatePortedSegments", refresh, 200)
	check(`SELECT COUNT(*) FROM "sponsorTimes" WHERE hidden=2`, 2)
	body["cid"] = 2
	upstream = `null`
	post(body, 502)
	upstream = `[{"UUID":"bad","category":"sponsor","actionType":"skip","segment":null,"videoDuration":100}]`
	post(body, 500)
	check(`SELECT COUNT(*) FROM "portVideo"`, 1)
	check(`SELECT COUNT(*) FROM privateDB."portVideo"`, 1)
}
