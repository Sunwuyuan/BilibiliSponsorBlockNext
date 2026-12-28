package rebsb_test

import (
	"bytes"
	"compress/gzip"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"unicode/utf16"

	"bsb/goapi/internal/cache"
	"bsb/goapi/internal/config"
	"bsb/goapi/internal/federation"
	"bsb/goapi/internal/httpserver"
	"bsb/goapi/internal/identity"
	"bsb/goapi/internal/ports"
	"bsb/goapi/internal/rebsb"
	"bsb/goapi/internal/segments"
	"bsb/goapi/internal/site"
	"bsb/goapi/internal/storage"
	"bsb/goapi/internal/users"
	"bsb/goapi/internal/votes"
)

func verifyPEMSignature(pubPEM string, msg, sig []byte) bool {
	block, _ := pem.Decode([]byte(pubPEM))
	if block == nil {
		return false
	}
	k, err := x509.ParsePKIXPublicKey(block.Bytes)
	if err != nil {
		return false
	}
	pub, ok := k.(ed25519.PublicKey)
	return ok && ed25519.Verify(pub, msg, sig)
}

func shaHex(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

func encodeNoHTML(t *testing.T, v any) []byte {
	t.Helper()
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		t.Fatal(err)
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte{'\n'})
}

func TestEndToEndMirrorProtocolV3ToFederationMerge(t *testing.T) {
	const (
		epoch      = "11111111-2222-4333-8444-555555555555"
		snapID     = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
		inviteUUID = "10000000-2000-4000-8000-300000000000"
	)
	token := inviteUUID + "." + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x42}, 32))
	if !rebsb.ValidMirrorToken(token) {
		t.Fatalf("expected valid mirror v3 token: %s", token)
	}

	userSecret := strings.Repeat("u", 36)
	userPublic := identity.Hash(userSecret, 5000)
	bannedUser := identity.Hash(strings.Repeat("b", 36), 5000)

	videoID := "BV1Me7wzSEUz"
	videoHash := identity.Hash(videoID, 1)

	sharedActiveUUID := strings.Repeat("a", 64) + "0"
	sharedLocallyHiddenUUID := strings.Repeat("b", 64) + "0"
	rebsbSnapUUID := strings.Repeat("c", 64) + "0"
	rebsbIncUUID := strings.Repeat("d", 64) + "0"
	bannedUUID := strings.Repeat("e", 64) + "0"
	portUUID := strings.Repeat("f", 64) + "0"

	// Build authentic business.sql.gz COPY archive with public + private tables.
	sqlDump := strings.Join([]string{
		`COPY public."sponsorTimes" ("videoID", "startTime", "endTime", votes, locked, "incorrectVotes", "UUID", "userID", "timeSubmitted", views, category, "actionType", service, "videoDuration", hidden, reputation, "shadowHidden", "hashedVideoID", "userAgent", description, "ytbID", "ytbSegmentUUID", "portUUID", cid) FROM stdin;`,
		fmt.Sprintf("%s\t1.5\t10.5\t4\t0\t1\t%s\t%s\t1710000000000\t120\tsponsor\tskip\tYouTube\t180\t0\t0\t0\t%s\tBSB/1.0\tshared\\tsegment\t\\N\t\\N\t\\N\t22", videoID, sharedActiveUUID, userPublic, videoHash),
		fmt.Sprintf("%s\t12\t20\t3\t0\t1\t%s\t%s\t1710000005000\t50\tintro\tskip\tYouTube\t180\t0\t0\t0\t%s\tBSB/1.0\t\t\\N\t\\N\t\\N\t22", videoID, sharedLocallyHiddenUUID, userPublic, videoHash),
		fmt.Sprintf("%s\t30\t45.25\t6\t0\t1\t%s\t%s\t1730000000000\t88.00\toutro\tskip\tYouTube\t180\t0\t0\t0\t%s\tReBSB/1.0\tnew on rebsb\t\\N\t\\N\t\\N\t22", videoID, rebsbSnapUUID, userPublic, videoHash),
		fmt.Sprintf("%s\t50\t60\t2\t0\t1\t%s\t%s\t1730000009000\t5\tfiller\tskip\tYouTube\t180\t0\t0\t0\t%s\tReBSB/1.0\t\t\\N\t\\N\t\\N\t22", videoID, bannedUUID, bannedUser, videoHash),
		`\.`,
		`COPY public."portVideo" ("bvID", "ytbID", "biliDuration", "ytbDuration", "UUID", hidden, votes, locked, "userID", "timeSubmitted", "hashedBvID", "userAgent", cid) FROM stdin;`,
		fmt.Sprintf("%s\tdQw4w9WgXcQ\t180\t181\t%s\t0\t5\t0\t%s\t1730000010000\t%s\tReBSB\t22", videoID, portUUID, userPublic, videoHash),
		`\.`,
		`COPY public."userNames" ("userID", "userName", locked) FROM stdin;`,
		fmt.Sprintf("%s\t空降先锋<A>\t0", userPublic),
		`\.`,
		`COPY public."shadowBannedUsers" ("userID") FROM stdin;`,
		bannedUser,
		`\.`,
		`COPY private.votes ("UUID", "userID", "hashedIP", type, "normalUserID", "originalType", id) FROM stdin;`,
		fmt.Sprintf("%s\t%s\tsaltip\t1\t\t-1\t1", rebsbSnapUUID, userPublic),
		`\.`,
		"",
	}, "\n")

	var gzBuf bytes.Buffer
	gzw := gzip.NewWriter(&gzBuf)
	if _, err := gzw.Write([]byte(sqlDump)); err != nil {
		t.Fatal(err)
	}
	if err := gzw.Close(); err != nil {
		t.Fatal(err)
	}
	snapBytes := gzBuf.Bytes()
	snapSHA := shaHex(snapBytes)

	// Prepare incremental transactions:
	// seq 11: included in snapshot (must be skipped!)
	// seq 12: normal incremental event adding rebsbIncUUID + updating views via VIEWS
	// seq 13: chunked UTF-16 incremental event updating rebsbSnapUUID votes 6 -> 11
	inc11Payload := `[{"table":"public.userNames","action":"UPDATE","old":"{\"userID\":\"` + userPublic + `\"}","row":"{\"userID\":\"` + userPublic + `\",\"userName\":\"SHOULD_SKIP\",\"locked\":0}"}]`

	old12, _ := json.Marshal(fmt.Sprintf(`{"UUID":%q}`, rebsbIncUUID))
	inc12Row, _ := json.Marshal(fmt.Sprintf(`{"UUID":%q,"videoID":%q,"cid":"22","startTime":70.5,"endTime":85.5,"votes":2,"locked":0,"incorrectVotes":1,"userID":%q,"timeSubmitted":1740000000000,"views":3.000,"category":"selfpromo","service":"YouTube","actionType":"skip","videoDuration":180,"hidden":0,"reputation":0,"shadowHidden":0,"hashedVideoID":%q,"userAgent":"ReBSB","description":"incremental"}`,
		rebsbIncUUID, videoID, userPublic, videoHash))
	inc12Payload := fmt.Sprintf(`[{"table":"public.sponsorTimes","action":"UPDATE","old":%s,"row":%s,"through":"5"},{"table":"public.sponsorTimes","action":"VIEWS","views":[{"uuid":%q,"delta":"10","id":"9"},{"uuid":%q,"delta":"99","id":"4"}]}]`,
		string(old12), string(inc12Row), rebsbSnapUUID, rebsbIncUUID)

	old13, _ := json.Marshal(fmt.Sprintf(`{"UUID":%q}`, rebsbSnapUUID))
	inc13Row, _ := json.Marshal(fmt.Sprintf(`{"UUID":%q,"videoID":%q,"cid":"22","startTime":30,"endTime":45.25,"votes":11,"locked":0,"incorrectVotes":1,"userID":%q,"timeSubmitted":1730000000000,"views":98,"category":"outro","service":"YouTube","actionType":"skip","videoDuration":180,"hidden":0,"reputation":0,"shadowHidden":0,"hashedVideoID":%q,"userAgent":"ReBSB/1.0","description":"块测试😀"}`,
		rebsbSnapUUID, videoID, userPublic, videoHash))
	inc13Payload := fmt.Sprintf(`[{"table":"public.sponsorTimes","action":"UPDATE","old":%s,"row":%s}]`,
		string(old13), string(inc13Row))

	inc14Row, _ := json.Marshal(fmt.Sprintf(`{"UUID":%q,"videoID":%q,"cid":"22","startTime":70.5,"endTime":85.5,"votes":7,"locked":0,"incorrectVotes":1,"userID":%q,"timeSubmitted":1740000000000,"views":12,"category":"selfpromo","service":"YouTube","actionType":"skip","videoDuration":180,"hidden":0,"reputation":0,"shadowHidden":0,"hashedVideoID":%q,"userAgent":"ReBSB","description":"post-prune update"}`,
		rebsbIncUUID, videoID, userPublic, videoHash))
	inc14Payload := fmt.Sprintf(`[{"table":"public.sponsorTimes","action":"UPDATE","old":%s,"row":%s}]`,
		string(old12), string(inc14Row))

	// Stand up Next primary server (simulating bsb.wuyuan.dev) first so Bridge can announce to it.
	nextDir := t.TempDir()
	nextCfgRaw := fmt.Sprintf(`{"mode":"development","port":0,"schemaFolder":"../../../api/databases","dbSchema":"../../../api/databases/_sponsorTimes.db.sql","privateDBSchema":"../../../api/databases/_private.db.sql","db":%q,"privateDB":%q}`,
		filepath.Join(nextDir, "public.db"), filepath.Join(nextDir, "private.db"))
	nextCfgPath := filepath.Join(nextDir, "config.json")
	if err := writeFile(nextCfgPath, []byte(nextCfgRaw)); err != nil {
		t.Fatal(err)
	}
	nextCfg, err := config.Load(nextCfgPath)
	if err != nil {
		t.Fatal(err)
	}
	nextDB, nextPriv, pg, err := storage.Open(t.Context(), nextCfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		nextDB.Close()
		if nextPriv != nil && nextPriv != nextDB {
			nextPriv.Close()
		}
	})

	// Seed Next's local pre-fork historical rows:
	// - sharedActiveUUID has local votes=99 (local state must win over ReBSB's votes=4!)
	// - sharedLocallyHiddenUUID has local hidden=1 (must stay hidden, NEVER resurrected by ReBSB!)
	if _, err := nextDB.Exec(`INSERT INTO "sponsorTimes" ("videoID",cid,"startTime","endTime",votes,locked,"UUID","userID","timeSubmitted",views,category,"actionType",service,"videoDuration",hidden,reputation,"shadowHidden","hashedVideoID","userAgent",description) VALUES
		(?, '22', 1.5, 10.5, 99, 1, ?, ?, 1710000000000, 500, 'sponsor', 'skip', 'YouTube', 180, 0, 0, 0, ?, 'Next', ''),
		(?, '22', 12, 20, 3, 0, ?, ?, 1710000005000, 50, 'intro', 'skip', 'YouTube', 180, 1, 0, 0, ?, 'Next', '')`,
		videoID, sharedActiveUUID, userPublic, videoHash,
		videoID, sharedLocallyHiddenUUID, userPublic, videoHash); err != nil {
		t.Fatal(err)
	}

	nextStore, err := cache.New(nextCfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { nextStore.Close() })
	nextMux := http.NewServeMux()
	// Placeholder server to allocate Next's loopback URL before federation.Register.
	var nextHandler http.Handler
	nextSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		nextHandler.ServeHTTP(w, r)
	}))
	t.Cleanup(nextSrv.Close)

	t.Setenv("BSB_FEDERATION_ORIGIN", "https://bsb.wuyuan.dev")
	t.Setenv("BSB_FEDERATION_DIR", filepath.Join(nextDir, "federation"))
	if err := federation.Register(nextMux, nextDB, pg, nextCfg); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { federation.Close(nextMux) })
	segments.Register(nextMux, nextDB, pg, nextCfg)
	ports.Register(nextMux, nextDB, nextPriv, pg, nextCfg)
	users.Register(nextMux, nextDB, pg, nextCfg)
	votes.Register(nextMux, nextDB, nextPriv, pg, nextCfg)
	site.RegisterDirect(nextMux, nextDB)
	nextHandler = httpserver.NormalizeRoute(nextStore.Wrap(httpserver.JSONBody(federation.Wrap(nextMux, nextMux))), nextMux)

	// Allocate Bridge HTTP server URL so the mock ReBSB primary can call back /api/mirror/challenge.
	var bridgeHandler http.Handler
	bridgeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bridgeHandler.ServeHTTP(w, r)
	}))
	t.Cleanup(bridgeSrv.Close)

	// Mock ReBSB Primary speaking authentic Mirror Protocol v3.
	var mu sync.Mutex
	var boundID, boundPub, ackedCursor string
	currentHighWater := "13"
	upstreamSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rawBody, _ := io.ReadAll(r.Body)
		if r.Header.Get("Authorization") != "Bearer "+token {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		nodeID := r.Header.Get("X-Mirror-ID")
		ts := r.Header.Get("X-Mirror-Time")
		sig, err := base64.StdEncoding.DecodeString(r.Header.Get("X-Mirror-Signature"))
		if err != nil || len(ts) != 13 {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		sigPayload := json.RawMessage("null")
		if r.Method != http.MethodGet && len(rawBody) > 0 {
			sigPayload = json.RawMessage(rawBody)
		}
		sigMsg := encodeNoHTML(t, []any{r.Method, r.URL.RequestURI(), ts, sigPayload})

		switch r.Method + " " + r.URL.Path {
		case "POST /api/mirror/report":
			var body struct {
				ID        string `json:"id"`
				Name      string `json:"name"`
				URL       string `json:"url"`
				PublicKey string `json:"publicKey"`
			}
			if json.Unmarshal(rawBody, &body) != nil || body.ID != nodeID || rebsb.NodeIDFromPublicPEM(body.PublicKey) != nodeID {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			if !verifyPEMSignature(body.PublicKey, sigMsg, sig) {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			// Perform inbound HTTPS/HTTP challenge callback to bridge!
			nonce := strings.Repeat("ab", 32)
			chalRes, cErr := http.Get(body.URL + "/api/mirror/challenge?nonce=" + nonce)
			if cErr != nil || chalRes.StatusCode != 200 {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			defer chalRes.Body.Close()
			var proof struct {
				ID        string          `json:"id"`
				Signature string          `json:"signature"`
				Health    json.RawMessage `json:"health"`
			}
			if json.NewDecoder(chalRes.Body).Decode(&proof) != nil || proof.ID != nodeID {
				w.WriteHeader(http.StatusForbidden)
				return
			}
			pSig, _ := base64.StdEncoding.DecodeString(proof.Signature)
			if !verifyPEMSignature(body.PublicKey, encodeNoHTML(t, []any{nonce, nodeID, proof.Health}), pSig) {
				w.WriteHeader(http.StatusForbidden)
				return
			}
			mu.Lock()
			boundID, boundPub = nodeID, body.PublicKey
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			w.Write(encodeNoHTML(t, map[string]any{
				"protocol": 3,
				"epoch":    epoch,
				"versions": map[string]string{"public": "48", "private": "23"},
			}))

		case "GET /api/mirror/snapshot":
			mu.Lock()
			pub := boundPub
			mu.Unlock()
			if nodeID != boundID || !verifyPEMSignature(pub, sigMsg, sig) {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			w.Write(encodeNoHTML(t, map[string]any{
				"id":                   snapID,
				"protocol":             3,
				"format":               "sql-gzip",
				"epoch":                epoch,
				"cursor":               "10",
				"includedTransactions": []string{"tx-11"},
				"versions":             map[string]string{"public": "48", "private": "23"},
				"createdAt":            "2026-12-16T00:00:00.000Z",
				"sha256":               snapSHA,
				"bytes":                len(snapBytes),
				"tables":               map[string]any{},
			}))

		case "GET /api/mirror/snapshot/" + snapID + "/download":
			mu.Lock()
			pub := boundPub
			mu.Unlock()
			if !verifyPEMSignature(pub, sigMsg, sig) {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			w.Write(snapBytes)

		case "GET /api/mirror/changes":
			mu.Lock()
			pub := boundPub
			mu.Unlock()
			if !verifyPEMSignature(pub, sigMsg, sig) {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			q := r.URL.Query()
			cur := q.Get("cursor")
			switch cur {
			case "10":
				w.Write(encodeNoHTML(t, map[string]any{
					"epoch":     epoch,
					"highWater": "13",
					"events": []map[string]any{
						{"sequence": "11", "transaction": "tx-11", "payload": inc11Payload, "digest": shaHex([]byte(inc11Payload))},
						{"sequence": "12", "transaction": "tx-12", "payload": inc12Payload, "digest": shaHex([]byte(inc12Payload))},
					},
				}))
			case "12":
				words := utf16.Encode([]rune(inc13Payload))
				off := 0
				fmt.Sscanf(q.Get("offset"), "%d", &off)
				end := min(off+40, len(words))
				if end < len(words) && utf16.IsSurrogate(rune(words[end-1])) && words[end-1] < 0xdc00 {
					end--
				}
				chunk := string(utf16.Decode(words[off:end]))
				w.Write(encodeNoHTML(t, map[string]any{
					"epoch":     epoch,
					"highWater": "13",
					"events":    []any{},
					"event": map[string]any{
						"sequence":    "13",
						"transaction": "tx-13",
						"digest":      shaHex([]byte(inc13Payload)),
						"offset":      off,
						"nextOffset":  end,
						"chunk":       chunk,
						"complete":    end == len(words),
					},
				}))
			case "13":
				mu.Lock()
				hw := currentHighWater
				mu.Unlock()
				if hw == "14" {
					w.Write(encodeNoHTML(t, map[string]any{
						"epoch":     epoch,
						"highWater": "14",
						"events": []map[string]any{
							{"sequence": "14", "transaction": "tx-14", "payload": inc14Payload, "digest": shaHex([]byte(inc14Payload))},
						},
					}))
				} else {
					w.Write(encodeNoHTML(t, map[string]any{
						"epoch":     epoch,
						"highWater": "13",
						"events":    []any{},
					}))
				}
			case "14":
				w.Write(encodeNoHTML(t, map[string]any{
					"epoch":     epoch,
					"highWater": "14",
					"events":    []any{},
				}))
			default:
				t.Fatalf("unexpected cursor %q", cur)
			}

		case "POST /api/mirror/ack":
			mu.Lock()
			pub := boundPub
			mu.Unlock()
			if !verifyPEMSignature(pub, sigMsg, sig) {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			var ack struct {
				Epoch  string `json:"epoch"`
				Cursor string `json:"cursor"`
			}
			_ = json.Unmarshal(rawBody, &ack)
			mu.Lock()
			ackedCursor = ack.Cursor
			mu.Unlock()
			w.Write([]byte(`{"ok":true}`))

		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(upstreamSrv.Close)

	routeClient := &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		clone := req.Clone(req.Context())
		switch req.URL.Scheme + "://" + req.URL.Host {
		case "https://bsb.wuyuan.dev":
			target, _ := url.Parse(nextSrv.URL)
			clone.URL.Scheme, clone.URL.Host, clone.Host = target.Scheme, target.Host, target.Host
		case "https://rebsb-bridge.example.org":
			target, _ := url.Parse(bridgeSrv.URL)
			clone.URL.Scheme, clone.URL.Host, clone.Host = target.Scheme, target.Host, target.Host
		}
		return http.DefaultTransport.RoundTrip(clone)
	})}

	bridgeStateDir := t.TempDir()
	bridge, err := rebsb.NewBridge(t.Context(), rebsb.Options{
		PrimaryURL:       upstreamSrv.URL,
		Token:            token,
		PublicURL:        bridgeSrv.URL,
		Name:             "Test ReBSB Bridge",
		StateDir:         bridgeStateDir,
		SinceMs:          1720000000000,
		FederationOrigin: "https://rebsb-bridge.example.org",
		FederationTarget: "https://bsb.wuyuan.dev",
		AllowLocal:       true,
		AnnounceClient:   routeClient,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = bridge.Close() })
	bridgeHandler = bridge.Handler()

	// Execute full mirror sync (report -> challenge -> snapshot -> incremental + chunked -> ack -> announce).
	// A pre-stats installation already has a cursor in the current epoch.
	if err := bridge.Journal().SetSetting("mirror_epoch", epoch); err != nil {
		t.Fatal(err)
	}
	if err := bridge.Journal().SetSetting("mirror_cursor", "10"); err != nil {
		t.Fatal(err)
	}
	if err := bridge.SyncOnce(t.Context()); err != nil {
		t.Fatalf("Bridge.SyncOnce failed: %v", err)
	}
	mu.Lock()
	gotAck := ackedCursor
	mu.Unlock()
	if gotAck != "13" {
		t.Fatalf("ackedCursor = %q, want 13", gotAck)
	}

	// Verify pre-cutoff shared segments (1710000000000) were skipped completely and zero bridge.sqlite exists!
	if _, statErr := os.Stat(filepath.Join(bridgeStateDir, "bridge.sqlite")); !os.IsNotExist(statErr) {
		t.Fatalf("expected zero bridge.sqlite replica database, got err=%v", statErr)
	}
	activeSegs, err := bridge.Journal().ActiveObjects("segment")
	if err != nil {
		t.Fatal(err)
	}
	if activeSegs[sharedActiveUUID] != "" || activeSegs[sharedLocallyHiddenUUID] != "" {
		t.Fatalf("pre-cutoff segments must not be staged in bridge: %+v", activeSegs)
	}
	if activeSegs[rebsbSnapUUID] == "" || activeSegs[rebsbIncUUID] == "" {
		t.Fatalf("post-cutoff segments missing from bridge spool: %+v", activeSegs)
	}

	// Verify bridge returns 501 on /api/site/* (no local report DB retained).
	bSiteRes, err := http.Get(bridgeSrv.URL + "/api/site/video/" + videoID + "/")
	if err != nil || bSiteRes.StatusCode != http.StatusNotImplemented {
		t.Fatalf("bridge site video expected 501, got %v, err=%v", bSiteRes, err)
	}
	bSiteRes.Body.Close()

	// Verify Next discovered https://rebsb-bridge.example.org via Bridge's POST /api/federation/announce!
	serversRes, err := http.Get(nextSrv.URL + "/api/federation/servers")
	if err != nil {
		t.Fatal(err)
	}
	serversBody, _ := io.ReadAll(serversRes.Body)
	serversRes.Body.Close()
	if !strings.Contains(string(serversBody), "https://rebsb-bridge.example.org") {
		t.Fatalf("Next did not discover bridge via /announce: %s", serversBody)
	}

	// Pull all signed events from Bridge into Next and verify full-stack API merging & deduplication!
	if err := federation.SyncPeerForTest(nextMux, "https://rebsb-bridge.example.org", routeClient); err != nil {
		t.Fatalf("SyncPeerForTest failed: %v", err)
	}
	checkStats := func(id string, views int64) {
		t.Helper()
		seg, err := federation.SegmentByUUID(t.Context(), nextMux, id)
		if err != nil || seg == nil || seg.Views == nil || *seg.Views != views || seg.Duration != 180 {
			t.Fatalf("wanted views=%d duration=180: %+v, %v", views, seg, err)
		}
	}
	checkStats(rebsbSnapUUID, 98)
	checkStats(rebsbIncUUID, 3)

	// Verify transient spool pruning: once Next confirms sync via signed /api/federation/replica,
	// Bridge deletes all staged event rows immediately (StagedEvents == 0)!
	acked, pruned, err := bridge.PruneOnce(t.Context())
	if err != nil {
		t.Fatalf("PruneOnce failed: %v", err)
	}
	spoolAfterPrune := bridge.Journal().Stats()
	if pruned <= 0 || acked != spoolAfterPrune.HeadSeq || spoolAfterPrune.StagedEvents != 0 {
		t.Fatalf("expected all staged events pruned (acked=%d pruned=%d stats=%+v)", acked, pruned, spoolAfterPrune)
	}
	goneRes, err := http.Get(bridgeSrv.URL + "/api/federation/feed?after=0")
	if err != nil || goneRes.StatusCode != http.StatusGone {
		t.Fatalf("expected 410 Gone for already-pruned feed cursor, got %v, err=%v", goneRes, err)
	}
	goneRes.Body.Close()

	// Verify Next's /api/federation/report serves video report cleanly from Next's own journal
	// even after Bridge pruned all staged events and returns 501 on /api/site/*!
	repRes, err := http.Get(nextSrv.URL + "/api/federation/report?server=https://rebsb-bridge.example.org&path=/video/" + videoID + "/")
	if err != nil || repRes.StatusCode != http.StatusOK {
		t.Fatalf("Next federation report fallback failed: %v, err=%v", repRes, err)
	}
	repBody, _ := io.ReadAll(repRes.Body)
	repRes.Body.Close()
	if strings.Contains(string(repBody), "SHOULD_SKIP") || !strings.Contains(string(repBody), rebsbSnapUUID) || !strings.Contains(string(repBody), `"views":"98"`) || !strings.Contains(string(repBody), `"duration":"03:00.000"`) {
		t.Fatalf("Next federation report unexpected body: %s", repBody)
	}

	// Verify seamless continuation AFTER pruning: upstream produces sequence 14,
	// Bridge stages 1 new event continuing from HeadSeq, Next pulls after=AckedSeq, and Bridge prunes back to 0!
	mu.Lock()
	currentHighWater = "14"
	mu.Unlock()
	if err := bridge.SyncOnce(t.Context()); err != nil {
		t.Fatalf("post-prune SyncOnce failed: %v", err)
	}
	if st := bridge.Journal().Stats(); st.StagedEvents != 1 || st.HeadSeq != acked+1 {
		t.Fatalf("expected 1 newly staged event at seq %d, got %+v", acked+1, st)
	}
	if err := federation.SyncPeerForTest(nextMux, "https://rebsb-bridge.example.org", routeClient); err != nil {
		t.Fatalf("post-prune SyncPeerForTest failed: %v", err)
	}
	if _, pruned2, err := bridge.PruneOnce(t.Context()); err != nil || pruned2 != 1 || bridge.Journal().Stats().StagedEvents != 0 {
		t.Fatalf("post-prune second PruneOnce failed: pruned=%d err=%v stats=%+v", pruned2, err, bridge.Journal().Stats())
	}
	checkStats(rebsbIncUUID, 12)
	// A pure counter transaction remains deliverable after the operation feed
	// has been pruned. A repeated delta and a repeated transaction count once.
	delta := fmt.Sprintf(`{"uuid":%q,"delta":"3","id":"10"}`, rebsbIncUUID)
	payload := fmt.Sprintf(`[{"table":"public.sponsorTimes","action":"VIEWS","views":[%s,%s,{"uuid":%q,"delta":"99","id":"5"},{"uuid":%q,"delta":"-1","id":"7"}]}]`, delta, delta, rebsbIncUUID, rebsbSnapUUID)
	for range 2 {
		if added, err := rebsb.ApplyTransaction(t.Context(), bridge.Journal(), 0, epoch, "15", "tx15", payload, shaHex([]byte(payload))); err != nil || added != 0 {
			t.Fatalf("stats transaction: %d, %v", added, err)
		}
		if err := federation.SyncPeerForTest(nextMux, bridge.Journal().Origin(), routeClient); err != nil {
			t.Fatal(err)
		}
		checkStats(rebsbIncUUID, 15)
		checkStats(rebsbSnapUUID, 97)
	}
	bad := fmt.Sprintf(`[{"table":"public.sponsorTimes","action":"VIEWS","views":[%s,{"uuid":%q,"delta":"-999","id":"11"}]}]`, delta, rebsbSnapUUID)
	if _, err := rebsb.ApplyTransaction(t.Context(), bridge.Journal(), 0, epoch, "16", "tx16", bad, shaHex([]byte(bad))); err != federation.ErrStatsBaseline || rebsb.ReadReplicaState(bridge.Journal()).Cursor != "15" {
		t.Fatalf("counter rollback: %v", err)
	}
	if err := federation.SyncPeerForTest(nextMux, bridge.Journal().Origin(), routeClient); err != nil {
		t.Fatal(err)
	}
	checkStats(rebsbIncUUID, 15)

	// 1. /api/skipSegments/<prefix>: local state wins on sharedActiveUUID (votes=99, locked=1),
	// sharedLocallyHiddenUUID stays hidden, bannedUUID excluded, rebsbSnapUUID (votes=11) & rebsbIncUUID (votes=2) merged!
	segRes, err := http.Get(nextSrv.URL + "/api/skipSegments/" + videoHash[:4])
	if err != nil || segRes.StatusCode != 200 {
		t.Fatalf("skipSegments returned %v, err=%v", segRes, err)
	}
	segBody, _ := io.ReadAll(segRes.Body)
	segRes.Body.Close()
	segJSON := string(segBody)
	for _, mustHave := range []string{sharedActiveUUID, rebsbSnapUUID, rebsbIncUUID, `"votes":99`, `"votes":11`, `"votes":7`} {
		if !strings.Contains(segJSON, mustHave) {
			t.Fatalf("skipSegments missing %s in %s", mustHave, segJSON)
		}
	}
	for _, mustExclude := range []string{sharedLocallyHiddenUUID, bannedUUID} {
		if strings.Contains(segJSON, mustExclude) {
			t.Fatalf("skipSegments leaked excluded UUID %s in %s", mustExclude, segJSON)
		}
	}

	// 2. /api/portVideo/<prefix>: federated YouTube port binding merged!
	portRes, err := http.Get(nextSrv.URL + "/api/portVideo/" + videoHash[:3])
	if err != nil || portRes.StatusCode != 200 {
		t.Fatalf("portVideo returned %v, err=%v", portRes, err)
	}
	portBody, _ := io.ReadAll(portRes.Body)
	portRes.Body.Close()
	if !strings.Contains(string(portBody), "dQw4w9WgXcQ") {
		t.Fatalf("portVideo missing federated binding: %s", portBody)
	}

	// 3. /api/getUsername & /api/userInfo: federated username & deduplicated segmentCount (1 local active + 2 ReBSB-only = 3)!
	uNameRes, err := http.Get(nextSrv.URL + "/api/getUsername?userID=" + userSecret)
	if err != nil || uNameRes.StatusCode != 200 {
		t.Fatalf("getUsername failed: %v", err)
	}
	uNameBody, _ := io.ReadAll(uNameRes.Body)
	uNameRes.Body.Close()
	var uNameDoc map[string]string
	if err := json.Unmarshal(uNameBody, &uNameDoc); err != nil || uNameDoc["userName"] != "空降先锋<A>" {
		t.Fatalf("getUsername missing federated name: %s", uNameBody)
	}

	uInfoRes, err := http.Get(nextSrv.URL + "/api/userInfo?userID=" + userSecret)
	if err != nil || uInfoRes.StatusCode != 200 {
		t.Fatalf("userInfo failed: %v", err)
	}
	var uInfo map[string]any
	if err := json.NewDecoder(uInfoRes.Body).Decode(&uInfo); err != nil {
		t.Fatal(err)
	}
	uInfoRes.Body.Close()
	if uInfo["segmentCount"] != float64(4) || uInfo["userName"] != "空降先锋<A>" {
		t.Fatalf("userInfo did not deduplicate shared history (want 4 unique [a,b,c,d] instead of 6): %+v", uInfo)
	}

	// 4. /api/voteOnSponsorTime on a ReBSB-only segment materializes-on-vote and records upvote!
	voterSecret := strings.Repeat("v", 36)
	voteReq, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("%s/api/voteOnSponsorTime?UUID=%s&userID=%s&type=1", nextSrv.URL, rebsbIncUUID, voterSecret), nil)
	voteRes, err := http.DefaultClient.Do(voteReq)
	if err != nil || voteRes.StatusCode != 200 {
		t.Fatalf("voteOnSponsorTime on federated segment failed: %v", voteRes)
	}
	voteRes.Body.Close()
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func writeFile(path string, data []byte) error {
	return os.WriteFile(path, data, 0600)
}
