package segments

import (
	"context"
	"crypto/sha256"
	"fmt"
	"net/http"
	"os"
	"strings"
	"testing"

	"bsb/goapi/internal/cache"
	"bsb/goapi/internal/identity"
)

func TestRedisSharedSegmentEntries(t *testing.T) {
	url := os.Getenv("SEGMENTS_TEST_REDIS_URL")
	if url == "" {
		t.Skip("requires isolated Redis database")
	}
	for _, compressed := range []bool{false, true} {
		t.Run(fmt.Sprintf("compression=%t", compressed), func(t *testing.T) { redisSharedEntries(t, url, compressed) })
	}
}

func redisSharedEntries(t *testing.T, url string, compressed bool) {
	ctx := context.Background()
	db, _, hash := fixture(t)
	cfg := map[string]any{"categoryConfigSignature": "fixture", "useCacheForSegmentGroups": true, "globalSalt": "pepper", "redis": map[string]any{"enabled": true, "url": url, "useCompression": compressed}}
	store, err := cache.New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	mux := http.NewServeMux()
	Register(mux, db, false, cfg)
	h := store.Wrap(mux)
	key := cache.SegmentsHashKey(hash, service)
	target := cache.SegmentTarget{VideoID: "vid", ReputationUserID: "user"}
	if err := store.InvalidateSegments(ctx, target); err != nil {
		t.Fatal(err)
	}
	defer store.InvalidateSegments(ctx, target)
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := db.Exec(query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO "sponsorTimes" ("UUID","hashedVideoID") VALUES ('public',$1)`, hash)
	path := "/api/skipSegments/" + hash[:6]
	w := request(h, path, "", "")
	raw, err := store.Get(ctx, key)
	if err != nil {
		t.Fatal(err)
	}
	expected := `[{"videoID":"vid","cid":"1","startTime":1,"endTime":10,"votes":0,"locked":0,"UUID":"public","userID":"user","category":"sponsor","actionType":"skip","videoDuration":90,"hidden":0,"reputation":0,"shadowHidden":0,"hashedVideoID":"` + hash + `","timeSubmitted":100,"description":"","ytbID":null,"ytbSegmentUUID":null,"portUUID":null}]`
	if string(raw) != expected {
		t.Fatalf("unexpected shared row %s", raw)
	}
	digest := sha256.Sum256(raw)
	var stamp uint64
	for _, b := range digest[:6] {
		stamp = stamp<<8 | uint64(b)
	}
	tag := fmt.Sprintf(`"skipSegmentsHash;%s;YouTube;%d;fixture"`, hash[:6], stamp)
	if w.Code != 200 || w.Header().Get("ETag") != tag {
		t.Fatalf("validator %v", w.Header())
	}
	if w = request(h, path, "", tag); w.Code != 304 {
		t.Fatalf("conditional status %d", w.Code)
	}
	if w = request(h, path+"?pageSize=1", "", tag); w.Code != 200 || w.Header().Get("ETag") != "" {
		t.Fatalf("page %d %v", w.Code, w.Header())
	}
	exec(`UPDATE "sponsorTimes" SET "UUID"='changed'`)
	if w = request(h, path, "", ""); !strings.Contains(w.Body.String(), `"UUID":"public"`) {
		t.Fatalf("missed cached row: %s", w.Body.String())
	}
	exec(`INSERT INTO "sponsorTimes" ("UUID","hashedVideoID","shadowHidden","startTime","endTime") VALUES ('owner',$1,1,20,30)`, hash)
	exec(`INSERT INTO privateDB."sponsorTimes" VALUES ('vid','1',$1,100,'YouTube')`, identity.Hash("192.0.2.9pepper", 5000))
	store.InvalidateSegments(ctx, target)
	w = request(h, path, "192.0.2.1", tag)
	if w.Code != 200 || w.Header().Get("ETag") != "" || strings.Contains(w.Body.String(), `"UUID":"owner"`) {
		t.Fatalf("public shadow group: %d %s", w.Code, w.Body.String())
	}
	w = request(h, path, "192.0.2.9", "")
	if w.Header().Get("Cache-Control") != "no-store" || !strings.Contains(w.Body.String(), `"UUID":"owner"`) {
		t.Fatalf("requester-only group %s", w.Body.String())
	}
	g, err := store.Get(ctx, store.GroupsKey("vid", "1", service))
	if err != nil || strings.Contains(string(g), `"UUID":"owner"`) {
		t.Fatalf("cached requester-only row %s %v", g, err)
	}
	exec(`INSERT INTO "sponsorTimes" ("UUID","hashedVideoID","actionType") VALUES ('label',$1,'full')`, hash)
	store.InvalidateSegments(ctx, target)
	labels := "/api/videoLabels/" + hash[:4]
	w = request(h, labels, "", "")
	if !strings.HasPrefix(w.Header().Get("ETag"), `"videoLabelHash;`) {
		t.Fatalf("labels %v %s", w.Header(), w.Body.String())
	}
	data, err := store.Get(ctx, store.LabelsHashKey(hash[:4], service))
	if err != nil || string(data) != `{"vid":{"segments":[{"cid":"1","category":"sponsor"}]}}` {
		t.Fatalf("labels cache: %s %v", data, err)
	}
	exec(`DROP TABLE "sponsorTimes"`)
	w = request(h, labels, "", "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"category":"sponsor"`) {
		t.Fatalf("label cache hit %s", w.Body.String())
	}
}
