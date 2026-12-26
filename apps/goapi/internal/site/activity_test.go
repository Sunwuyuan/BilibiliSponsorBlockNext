package site

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"bsb/goapi/internal/identity"
	"bsb/goapi/internal/storage"
)

func TestPrivateActivity(t *testing.T) {
	db, priv, pg, err := storage.Open(t.Context(), object{"db": ":memory:", "privateDB": ":memory:", "schemaFolder": "../../../api/databases"})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	defer priv.Close()
	mux := http.NewServeMux()
	Register(mux, db, pg, nil)
	_, err = db.Exec(`INSERT INTO "sponsorTimes" ("videoID","startTime","endTime",votes,"UUID","userID","timeSubmitted",views,category,"shadowHidden") VALUES ('BV1',1,3,0,'mine','me',200,1,'intro',0),('BV2',2,5,3,'other','someone',300,4,'outro',0);
 INSERT INTO "videoInfo" ("videoID",cid,"channelID",title,part,published) VALUES ('BV1','','42','Part two',2,0);
 INSERT INTO privateDB.votes ("UUID","userID","normalUserID","hashedIP",type) VALUES ('other','anon','me','ip-secret',1),('mine','anon2','someone','ip-secret',0),('mine','anon3','me','ip-secret',20);
 INSERT INTO privateDB."categoryVotes" ("UUID","userID","hashedIP",category,"timeSubmitted") VALUES ('other','me','ip-secret','sponsor',456);
 INSERT INTO "portVideo" ("UUID","userID","bvID","ytbID","biliDuration","ytbDuration","timeSubmitted","hashedBvID") VALUES ('port','me','BV3','youtube',10,11,30,'hash');
 INSERT INTO privateDB."portVideoVotes" ("bvID","UUID","userID","hashedIP",type,"timeSubmitted") VALUES ('BV3','port','me','ip-secret',2,456);`)
	if err != nil {
		t.Fatal(err)
	}
	get := func(actor, query string, status int) []object {
		t.Helper()
		r := httptest.NewRequest("POST", "/api/myActivity?"+query, strings.NewReader("{}"))
		if actor != "" {
			r = r.WithContext(identity.WithFederationUser(r.Context(), actor))
		}
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		if w.Code != status || w.Header().Get("Cache-Control") != "private, no-store" || strings.Contains(w.Body.String(), "ip-secret") {
			t.Fatal(w.Code, w.Body.String())
		}
		if status != 200 {
			return nil
		}
		var result struct {
			Records []object
			User    string
		}
		if json.Unmarshal(w.Body.Bytes(), &result) != nil || result.User != actor || result.Records == nil {
			t.Fatal(w.Body.String())
		}
		return result.Records
	}
	get("", "kind=votes&page=1", 401)
	get("me", "kind=votes&page=1&userID=someone", 400)
	get("me", "kind=votes&page=0", 400)
	for kind, id := range map[string]string{"submissions": "mine", "votes": "other", "categories": "other", "ports": "port", "portVotes": "port"} {
		rows := get("me", "kind="+kind+"&page=1", 200)
		if len(rows) != 1 || rows[0]["uuid"] != id {
			t.Fatal(kind, rows)
		}
		if kind == "submissions" && (rows[0]["title"] != "Part two" || rows[0]["part"] != float64(2)) {
			t.Fatal(rows)
		}
		if kind == "votes" && (rows[0]["choice"] != float64(1) || rows[0]["at"] != float64(0)) {
			t.Fatal(rows)
		}
		if len(get("stranger", "kind="+kind+"&page=1", 200)) != 0 {
			t.Fatal("leaked", kind)
		}
	}

	_, err = db.Exec(`INSERT INTO "sponsorTimes" ("videoID","startTime","endTime",votes,"UUID","userID","timeSubmitted",views,category,"shadowHidden") SELECT 'video',1,5,1,printf('id%03d',n),'me',300,1,'intro',0 FROM (WITH RECURSIVE nums(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM nums WHERE n<20) SELECT n FROM nums)`)
	if err != nil {
		t.Fatal(err)
	}
	first, second := get("me", "kind=submissions&page=1", 200), get("me", "kind=submissions&page=2", 200)
	if len(first) != 20 || len(second) != 1 || second[0]["uuid"] != "mine" {
		t.Fatal(first, second)
	}
}
