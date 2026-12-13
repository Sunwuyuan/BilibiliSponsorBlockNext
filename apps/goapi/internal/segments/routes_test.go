package segments

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"bsb/goapi/internal/identity"
	"bsb/goapi/internal/storage"

	_ "github.com/mattn/go-sqlite3"
)

func fixture(t testing.TB) (*sql.DB, *http.ServeMux, string) {
	t.Helper()
	db, err := sql.Open("sqlite3", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { db.Close() })
	_, err = db.Exec(`CREATE TABLE "sponsorTimes" ("videoID" TEXT DEFAULT 'vid',cid TEXT DEFAULT '1',category TEXT DEFAULT 'sponsor',"actionType" TEXT DEFAULT 'skip',"startTime" REAL DEFAULT 1,"endTime" REAL DEFAULT 10,"UUID" TEXT,"videoDuration" REAL DEFAULT 90,locked INTEGER DEFAULT 0,votes INTEGER DEFAULT 0,description TEXT DEFAULT '',hidden INTEGER DEFAULT 0,"shadowHidden" INTEGER DEFAULT 0,"timeSubmitted" INTEGER DEFAULT 100,reputation REAL DEFAULT 0,"userID" TEXT DEFAULT 'user',service TEXT DEFAULT 'YouTube',"hashedVideoID" TEXT,views INTEGER DEFAULT 0);
 ALTER TABLE "sponsorTimes" ADD "ytbID" TEXT;
 ALTER TABLE "sponsorTimes" ADD "ytbSegmentUUID" TEXT;
 ALTER TABLE "sponsorTimes" ADD "portUUID" TEXT;
 CREATE TABLE "lockCategories" ("videoID" TEXT,service TEXT,category TEXT);
 ATTACH ':memory:' AS privateDB;
 CREATE TABLE privateDB."sponsorTimes" ("videoID" TEXT,cid TEXT,"hashedIP" TEXT,"timeSubmitted" INTEGER,service TEXT);`)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	Register(mux, db, false, map[string]any{"globalSalt": "pepper"})
	return db, mux, fmt.Sprintf("%x", sha256.Sum256([]byte("vid")))
}

func BenchmarkSkipSegments(b *testing.B) {
	for _, step := range []int{12, 3} {
		b.Run(map[int]string{12: "separate", 3: "overlapping"}[step], func(b *testing.B) {
			db, mux, hash := fixture(b)
			for i := range 6 {
				_, err := db.Exec(`INSERT INTO sponsorTimes(UUID,hashedVideoID,startTime,endTime,userID,votes) VALUES (?,?,?,?,?,?)`, fmt.Sprint(i), hash, i*step, i*step+10, fmt.Sprintf("user-%d", i), i)
				if err != nil {
					b.Fatal(err)
				}
			}
			r := httptest.NewRequest("GET", "/api/skipSegments?videoID=vid", nil)
			b.ReportAllocs()
			for b.Loop() {
				w := httptest.NewRecorder()
				mux.ServeHTTP(w, r)
				if w.Code != 200 || w.Body.Len() < 50 {
					b.Fatal(w.Code, w.Body)
				}
			}
		})
	}
}

func request(mux http.Handler, path, ip, etag string) *httptest.ResponseRecorder {
	r := httptest.NewRequest("GET", path, nil)
	r.Header.Set("X-Forwarded-For", ip)
	r.Header.Set("If-None-Match", etag)
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, r)
	return w
}

func TestInjectedPublicAndPrivateReaders(t *testing.T) {
	public, _, hash := fixture(t)
	private, err := sql.Open("sqlite3", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer private.Close()
	private.SetMaxOpenConns(1)
	if _, err = private.Exec(`CREATE TABLE "sponsorTimes" ("videoID" TEXT,cid TEXT,"hashedIP" TEXT,"timeSubmitted" INTEGER,service TEXT)`); err != nil {
		t.Fatal(err)
	}
	if _, err = private.Exec(`INSERT INTO "sponsorTimes" VALUES ('vid','1',$1,100,'YouTube')`, identity.Hash("192.0.2.20pepper", 5000)); err != nil {
		t.Fatal(err)
	}
	if _, err = public.Exec(`INSERT INTO "sponsorTimes" ("UUID","hashedVideoID","shadowHidden","actionType","startTime","endTime") VALUES ('private',$1,1,'skip',1,10), ('public-label',$1,0,'full',20,30)`, hash); err != nil {
		t.Fatal(err)
	}
	readers, err := storage.OpenReaders(context.Background(), nil, public, private, false)
	if err != nil {
		t.Fatal(err)
	}
	defer readers.Close()
	fallback, err := sql.Open("sqlite3", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer fallback.Close()
	mux := http.NewServeMux()
	Register(mux, fallback, false, map[string]any{"globalSalt": "pepper"})
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mux.ServeHTTP(w, r.WithContext(storage.WithReaders(r.Context(), readers)))
	})
	for _, tc := range []struct{ path, id string }{{"/api/skipSegments/" + hash[:4], "private"}, {"/api/videoLabels?videoID=vid", "public-label"}} {
		w := request(h, tc.path, "192.0.2.20", "")
		if w.Code != 200 || !strings.Contains(w.Body.String(), `"UUID":"`+tc.id+`"`) {
			t.Fatalf("%s: %d %s", tc.path, w.Code, w.Body.String())
		}
	}
}

func TestSkipVisibilityAndCache(t *testing.T) {
	db, mux, hash := fixture(t)
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := db.Exec(query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO "sponsorTimes" ("UUID","hashedVideoID",votes) VALUES ('public',$1,-1),('downvoted',$1,-2)`, hash)
	path := "/api/skipSegments/" + strings.ToUpper(hash[:5])
	w := request(mux, path, "", "")
	tag := w.Header().Get("ETag")
	if w.Code != 200 || tag != "" || w.Header().Get("Cache-Tag") != "sb-segments-"+hash[:4] || !strings.Contains(w.Body.String(), `"UUID":"public"`) || strings.Contains(w.Body.String(), "downvoted") {
		t.Fatalf("public: %v %s", w.Header(), w.Body.String())
	}
	w = request(mux, path+"?page=2", "", tag)
	if w.Code != 200 || w.Header().Get("ETag") != "" || !strings.Contains(w.Body.String(), `"items":[]`) {
		t.Fatalf("page: %v %s", w.Header(), w.Body.String())
	}
	exec(`INSERT INTO "sponsorTimes" ("UUID","hashedVideoID",cid,"shadowHidden") VALUES ('shadow',$1,'2',1)`, hash)
	ip := "198.51.100.9"
	owner := ip + "pepper"
	for i := 0; i < 5000; i++ {
		owner = fmt.Sprintf("%x", sha256.Sum256([]byte(owner)))
	}
	exec(`INSERT INTO privateDB."sponsorTimes" VALUES ('vid','',$1,100,'YouTube')`, owner)
	for _, tc := range []struct {
		path, ip string
		present  bool
	}{{path, ip, true}, {path, "198.51.100.1", false}, {path + "?category=intro", ip, false}, {"/api/skipSegments?videoID=vid&cid=2", ip, true}, {"/api/skipSegments?videoID=vid&cid=1", ip, false}} {
		w = request(mux, tc.path, tc.ip, tag)
		if w.Code != 200 || w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("Cloudflare-CDN-Cache-Control") != "no-store" || w.Header().Get("Cache-Tag") != "" || w.Header().Get("ETag") != "" || strings.Contains(w.Body.String(), `"UUID":"shadow"`) != tc.present {
			t.Errorf("%s %s: %v %s", tc.path, tc.ip, w.Header(), w.Body.String())
		}
	}
	exec(`DETACH privateDB`)
	w = request(mux, path, ip, "")
	if w.Code != 200 || strings.Contains(w.Body.String(), `"UUID":"shadow"`) {
		t.Fatalf("private database unavailable: %s", w.Body.String())
	}
}

func TestSelectionBoundaries(t *testing.T) {
	base := segment{Category: "sponsor", Action: "skip", Times: [2]float64{0, 10}, Votes: 8, UUID: "base"}
	for _, tc := range []struct {
		start  float64
		action string
		count  int
	}{{9, "skip", 1}, {9.01, "skip", 2}, {4, "mute", 1}, {4.01, "mute", 2}, {10, "skip", 2}} {
		other := base
		other.Action = tc.action
		other.Times = [2]float64{tc.start, 10}
		other.Locked = 1
		other.UUID = "locked"
		other.Votes = -1
		got := chooseGroups(buildGroups([]segment{base, other}))
		if len(got) != tc.count || (tc.count == 1 && got[0].UUID != "locked") {
			t.Errorf("%+v => %+v", tc, got)
		}
	}
}

func TestReputationRankingAcrossBatches(t *testing.T) {
	db, mux, hash := fixture(t)
	for i := range 65 {
		if _, err := db.Exec(`INSERT INTO sponsorTimes(UUID,hashedVideoID,userID,reputation,votes) VALUES (?,?,?,?,?)`, fmt.Sprintf("entry-%d", i), hash, fmt.Sprintf("actor-%d", i), 1, 1); err != nil {
			t.Fatal(err)
		}
	}
	// A single candidate in the second batch has a higher score. Everyone
	// else has enough downvotes to cap their original reputation below zero.
	if _, err := db.Exec(`INSERT INTO sponsorTimes(UUID,hashedVideoID,userID,"videoID",votes,views)
		SELECT UUID || '-' || n, 'other',userID,'other',-1,10 FROM sponsorTimes
		CROSS JOIN (SELECT 1 n UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4)
		WHERE userID <> 'actor-64'`); err != nil {
		t.Fatal(err)
	}
	w := request(mux, "/api/skipSegments?videoID=vid", "", "")
	var selected []segment
	if err := json.Unmarshal(w.Body.Bytes(), &selected); err != nil || len(selected) != 1 || selected[0].UUID != "entry-64" {
		t.Fatalf("ranking: %s (%v)", w.Body, err)
	}
}

func TestSeparateSegmentsWithGlobalCompetition(t *testing.T) {
	for _, action := range []string{"poi", "full"} {
		items := []segment{{Action: action, Times: [2]float64{1, 2}, Votes: 1}, {Action: action, Times: [2]float64{3, 4}, Votes: 2}}
		got := (api{}).selectPage(t.Context(), items, map[string]float64{}, false)
		if len(got) != 1 || got[0].Votes != 2 {
			t.Errorf("%s winner: %+v", action, got)
		}
	}
}

func TestAdditionalRoutes(t *testing.T) {
	db, mux, hash := fixture(t)
	id := strings.Repeat("a", 65)
	_, err := db.Exec(`INSERT INTO "sponsorTimes" ("UUID","hashedVideoID",category,"actionType",locked,"shadowHidden") VALUES ($1,$2,'sponsor','full',0,0),('winner',$2,'selfpromo','full',1,0),('shadow-label',$2,'sponsor','full',1,1)`, id, hash)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		path     string
		status   int
		contains string
	}{
		{"/api/videoLabels?videoID=vid", 200, `"UUID":"winner"`},
		{"/api/videoLabels/" + hash[:4], 200, `"segments":[{"cid":"1","category":"selfpromo"}]`},
		{"/api/segmentInfo?UUID=" + id, 200, `"actionType":"full"`},
		{"/api/searchSegments?videoID=vid&actionType=full&ignored=false", 200, `"segmentCount":2`},
		{"/api/chapterNames?channelID=x&description=test", 501, "Not Implemented"},
		{"/api/skipSegments/abc", 400, "Hash prefix"},
		{"/api/skipSegments/abcd?videoID=vid", 400, "Unknown query"},
		{"/api/skipSegments?videoID=vid&cid=01", 400, "cid parameter"},
		{"/api/skipSegments?videoID=vid&categories=%5B%5D", 400, "No valid categories"},
	} {
		w := request(mux, tc.path, "", "")
		if w.Code != tc.status || !strings.Contains(w.Body.String(), tc.contains) {
			t.Errorf("%s: %d %s", tc.path, w.Code, w.Body.String())
		}
		if w.Code == 200 && !json.Valid(w.Body.Bytes()) {
			t.Errorf("invalid JSON %s", w.Body.String())
		}
	}
}
