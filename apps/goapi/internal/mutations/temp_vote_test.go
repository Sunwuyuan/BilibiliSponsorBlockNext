package mutations

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"bsb/goapi/internal/cache"
	"bsb/goapi/internal/ports"
)

func TestTempVIPGrantVotingAndRevocation(t *testing.T) {
	addr := os.Getenv("MUTATIONS_TEST_REDIS_URL")
	if addr == "" {
		t.Skip("requires a disposable Redis database")
	}
	ctx := t.Context()
	db, _ := setup(t)
	_, err := db.Exec(`CREATE TABLE privateDB."tempVipLog" ("issuerUserID" TEXT,"targetUserID" TEXT,enabled INTEGER,"updatedAt" INTEGER);
 CREATE TABLE privateDB."portVideoVotes" ("bvID" TEXT,"UUID" TEXT,type INTEGER,"originalVotes" INTEGER,"userID" TEXT,"hashedIP" TEXT,"timeSubmitted" INTEGER);
 CREATE TABLE "portVideo" ("UUID" TEXT,"bvID" TEXT,"userID" TEXT,votes INTEGER);
 CREATE TABLE "sponsorTimes" ("portUUID" TEXT,hidden INTEGER)`)
	if err != nil {
		t.Fatal(err)
	}
	cfg := map[string]any{"redis": map[string]any{"enabled": true, "useCompression": true, "url": addr}}
	store, err := cache.New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	mux := http.NewServeMux()
	Register(mux, db, nil, false, cfg)
	ports.Register(mux, db, nil, false, cfg)
	app := store.Wrap(mux)
	request := func(path, body string) {
		t.Helper()
		r := httptest.NewRequest("POST", path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		app.ServeHTTP(w, r)
		if w.Code != 200 {
			t.Fatalf("%s returned %d %s", path, w.Code, w.Body.String())
		}
	}
	const videoA = "BV1xx411c7mD"
	const videoB = "BV1xx411c7mE"
	const voter = "temporary-moderator-vote-integration"
	principal := publicID(voter)
	grant := "vip.temp." + principal
	defer store.Invalidate(ctx, grant)
	if _, err := db.Exec(`INSERT INTO "vipUsers" VALUES (?)`, publicID("issuer")); err != nil {
		t.Fatal(err)
	}
	for vid, ch := range map[string]string{videoA: "123", videoB: "456"} {
		key := "video.detail.v2.videoID." + vid
		data, _ := json.Marshal(channel{ch, "publisher"})
		if err := store.Set(ctx, key, data, time.Minute); err != nil {
			t.Fatal(err)
		}
		defer store.Invalidate(ctx, key)
	}
	downvote := func(vid, uuid string, want int) {
		t.Helper()
		if _, err := db.Exec(`INSERT INTO "portVideo" VALUES (?,?,'submitter',0)`, uuid, vid); err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal(map[string]any{"UUID": uuid, "bvID": vid, "userID": voter, "type": 0})
		request("/api/votePort", string(raw))
		var got int
		if err := db.QueryRow(`SELECT votes FROM "portVideo" WHERE "UUID"=?`, uuid).Scan(&got); err != nil || got != want {
			t.Fatalf("%s downvote got %d, want %d, err %v", uuid, got, want, err)
		}
	}
	endpoint := "/api/addUserAsTempVIP?userID=" + principal + "&adminUserID=issuer"
	request(endpoint+"&enabled=true&channelVideoID="+videoA, "")
	downvote(videoA, "grant-first", -2)
	downvote(videoB, "out-of-scope", -1)
	request(endpoint+"&enabled=true&channelVideoID="+videoB, "")
	downvote(videoA, "replaced-channel", -1)
	downvote(videoB, "grant-second", -2)
	request(endpoint, "")
	downvote(videoB, "revoked", -1)
}
