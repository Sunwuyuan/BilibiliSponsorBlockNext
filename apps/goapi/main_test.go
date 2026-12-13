package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"bsb/goapi/internal/cache"
	"bsb/goapi/internal/config"
	"bsb/goapi/internal/storage"
)

// Check the assembled server as well as individual packages. A handler can pass
// its package tests while missing a registration or colliding with another one.
func TestPublicRoutesAreMounted(t *testing.T) {
	dir := t.TempDir()
	schemas, err := filepath.Abs("../api/databases")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "config.json")
	data, err := json.Marshal(map[string]any{"db": filepath.Join(dir, "public.db"), "privateDB": filepath.Join(dir, "private.db"), "schemaFolder": schemas, "dbSchema": filepath.Join(schemas, "_sponsorTimes.db.sql"), "privateDBSchema": filepath.Join(schemas, "_private.db.sql"), "mode": "test"})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	cfg, err := config.Load(path)
	if err != nil {
		t.Fatal(err)
	}
	db, private, pg, err := storage.Open(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	defer private.Close()
	store, err := cache.New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	mux := http.NewServeMux()
	_ = handler(mux, store, db, private, pg, cfg)
	methods := map[string]string{
		"GET":    `skipSegments skipSegments/abcd chapterNames cidReplacement searchSegments voteOnSponsorTime viewedVideoSponsorTime getUsername userID getViewsForUser getSavedTimeForUser contributionStats communityStats userInfo userStats status/test status ready ota capabilities mirror/status lockCategories lockCategories/abcd lockReason isUserVIP segmentInfo featureFlag/test videoLabels videoLabels/abcd portVideo portVideo/abcd`,
		"POST":   `skipSegments cidReplacement voteOnSponsorTime viewedVideoSponsorTime setUsername mirror/report lockCategories shadowBanUser warnUser addUserAsVIP addUserAsTempVIP segmentShift clearCache purgeAllSegments feature portVideo votePort updatePortedSegments`,
		"DELETE": `lockCategories`,
	}
	for method, paths := range methods {
		for _, path := range strings.Fields(paths) {
			r := httptest.NewRequest(method, "/api/"+path, nil)
			if _, pattern := mux.Handler(r); !strings.HasPrefix(pattern, method+" ") {
				t.Errorf("missing %s %s (pattern %q)", method, path, pattern)
			}
		}
	}
}
