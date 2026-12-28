package federation

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestMaterializedSharingAndDeduplication(t *testing.T) {
	local := fixture(t, "https://bsb.wuyuan.dev")
	mux := http.NewServeMux()
	registry.Store(mux, local)
	t.Cleanup(func() {
		local.closeReader()
		registry.Delete(mux)
	})

	bridgeDir := t.TempDir()
	bridge, err := OpenBridgeJournal("https://rebsb-bridge.example.org", "https://bsb.wuyuan.dev", bridgeDir, false)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = bridge.Close() })

	// Verify single-peer announce enforcement on BridgeJournal.
	stranger := fixture(t, "https://stranger.example")
	if w := request(bridge, "POST", prefix+"/announce", stranger.descriptor(), nil); w.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for non-target announce, got %d", w.Code)
	}
	if w := request(bridge, "POST", prefix+"/announce", local.descriptor(), nil); w.Code != http.StatusOK {
		t.Fatalf("expected 200 for designated target announce, got %d: %s", w.Code, w.Body.String())
	}

	// Set up a legacy user who also migrated an Ed25519 key on bsb.wuyuan.dev.
	pubKey, privKey, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	keyHex := hex.EncodeToString(pubKey)
	legacyUser := digest("legacy-contributor")
	nativeUser := account(keyHex)
	local.append(local.db, "derived", legacyUser, obj{
		"key":        keyHex,
		"acceptance": sign(privKey, "derived", obj{"origin": local.url, "user": legacyUser, "key": keyHex}),
	})

	sharedUUID := strings.Repeat("1", 64) + "0"
	rebsbOnlyUUID := strings.Repeat("2", 64) + "0"
	videoID := "BV1Me7wzSEUz"
	videoHash := digest(videoID)
	portUUID := strings.Repeat("3", 64) + "0"
	histTime := time.Date(2025, 5, 10, 8, 0, 0, 0, time.UTC).UnixMilli()
	newTime := time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC).UnixMilli()

	// Pre-fork segment exists locally on bsb.wuyuan.dev.
	exec(local.app, "INSERT INTO sponsorTimes VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL,NULL)", sharedUUID, legacyUser, videoID, "11", 10.0, 20.0, "sponsor", "skip", 5, 0, 0)
	local.scan()

	// Bridge publishes both the shared historical segment (with original timestamp) and a ReBSB-only segment + port + username.
	batch, err := bridge.BeginBatch()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := batch.ObserveSegment(legacyUser, histTime, sharedUUID, videoID, "11", 10.0, 20.0, "sponsor", "skip", 3); err != nil {
		t.Fatal(err)
	}
	if _, err := batch.ObserveSegment(nativeUser, newTime, rebsbOnlyUUID, videoID, "11", 35.0, 48.0, "intro", "skip", 2); err != nil {
		t.Fatal(err)
	}
	if _, err := batch.ObservePort(legacyUser, newTime, portUUID, videoID, "dQw4w9WgXcQ", "11", 4); err != nil {
		t.Fatal(err)
	}
	if _, err := batch.ObserveName(legacyUser, histTime, "ReBSBAuthor"); err != nil {
		t.Fatal(err)
	}
	if err := batch.Commit(); err != nil {
		t.Fatal(err)
	}

	// Sync bridge into local primary.
	local.discover(local.db, bridge.Origin())
	local.syncPeer(bridge.Origin(), func(_ string, path string, _ int64, _ obj) (any, error) {
		w := request(bridge, "GET", path, nil, nil)
		return parse(w.Body.Bytes())
	})

	// Test backfill reset to ensure existing journal.sqlite migration produces identical projections.
	exec(local.db, "DELETE FROM fed_segments; DELETE FROM fed_ports; DELETE FROM fed_names; DELETE FROM settings WHERE k IN ('materializedVersion','materializedCursor')")
	local.ensureMaterializedSync(5000)

	segs, err := SegmentsByHashPrefix(t.Context(), mux, videoHash[:4])
	if err != nil || len(segs) != 2 {
		t.Fatalf("SegmentsByHashPrefix got %v, err=%v", segs, err)
	}
	// Verify nativeUser was canonicalized to legacyUser through trusted derived_links!
	for _, s := range segs {
		if s.UUID == rebsbOnlyUUID && (s.User != legacyUser || s.SubmittedAt != newTime) {
			t.Fatalf("expected canonical user %s and submittedAt %d, got %+v", legacyUser, newTime, s)
		}
	}

	ports, err := PortsByHashPrefix(t.Context(), mux, videoHash[:3])
	if err != nil || len(ports) != 1 || ports[0].Youtube != "dQw4w9WgXcQ" {
		t.Fatalf("PortsByHashPrefix got %+v, err=%v", ports, err)
	}

	uname, err := Username(t.Context(), mux, nativeUser)
	if err != nil || uname != "ReBSBAuthor" {
		t.Fatalf("Username for migrated native ID got %q, err=%v", uname, err)
	}
	matches, err := SearchUsers(t.Context(), mux, "ReBSB", false, 10)
	if err != nil || len(matches) != 1 || matches[0].UserID != legacyUser {
		t.Fatalf("SearchUsers got %+v, err=%v", matches, err)
	}

	// Community stats must exclude sharedUUID, already-covered videoID, and already-active local contributor (nativeUser -> legacyUser),
	// counting ONLY rebsbOnlyUUID in TotalSubmissions and CommunitySubmissions!
	comm, err := Community(t.Context(), mux, time.Date(2026, 12, 16, 12, 0, 0, 0, time.UTC))
	if err != nil {
		t.Fatal(err)
	}
	if comm.CoveredVideos != 0 || comm.Active30 != 1 || comm.TotalSubmissions != 1 || comm.CommunitySubmissions != 1 || comm.Contributors != 0 || comm.Days["2025-05-10"].Submissions != 0 || comm.Days["2026-12-15"].Submissions != 1 {
		t.Fatalf("Community did not deduplicate shared pre-fork history: %+v", comm)
	}

	// Peer ranking report must count only the 1 non-duplicate segment on bridge.
	leaders, err := local.peerDeltaLeaders(t.Context(), bridge.Origin())
	if err != nil || len(leaders) != 1 || leaders[0].userID != legacyUser || leaders[0].submissions != 1 || leaders[0].name != "ReBSBAuthor" {
		t.Fatalf("peerDeltaLeaders got %+v, err=%v", leaders, err)
	}

	// Subsequent vote update on bridge must keep original submitted_at while updating votes and head timestamp.
	b2, err := bridge.BeginBatch()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := b2.ObserveSegment(nativeUser, newTime, rebsbOnlyUUID, videoID, "11", 35.0, 48.0, "intro", "skip", 9); err != nil {
		t.Fatal(err)
	}
	if err := b2.Commit(); err != nil {
		t.Fatal(err)
	}
	local.syncPeer(bridge.Origin(), func(_ string, path string, _ int64, _ obj) (any, error) {
		w := request(bridge, "GET", path, nil, nil)
		return parse(w.Body.Bytes())
	})
	updated, err := SegmentByUUID(t.Context(), mux, rebsbOnlyUUID)
	if err != nil || updated == nil || updated.Votes != 9 || updated.SubmittedAt != newTime || updated.UpdatedAt <= newTime {
		t.Fatalf("updated segment mismatch: %+v, err=%v", updated, err)
	}
}
