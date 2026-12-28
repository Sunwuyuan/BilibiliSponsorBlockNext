package rebsb

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf16"

	"bsb/goapi/internal/federation"
	"bsb/goapi/internal/httpserver"
	"bsb/goapi/internal/status"
)

var errIncrementalGap = errors.New("incremental sequence gap")

type Options struct {
	PrimaryURL       string
	Token            string
	PublicURL        string
	Name             string
	StateDir         string
	FederationOrigin string
	FederationTarget string
	Interval         time.Duration
	SinceMs          int64
	AdvertiseReady   bool
	AllowLocal       bool
	HTTPClient       *http.Client
	AnnounceClient   *http.Client
}

func envOr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func OptionsFromEnv(cfg map[string]any) (Options, error) {
	primary := strings.TrimRight(envOr("BSB_REBSB_PRIMARY_URL", envOr("MIRROR_PRIMARY_URL", "https://bsb.prts.cc")), "/")
	token := envOr("BSB_REBSB_TOKEN", os.Getenv("MIRROR_TOKEN"))
	pubURL := strings.TrimRight(envOr("BSB_REBSB_PUBLIC_URL", envOr("MIRROR_PUBLIC_URL", os.Getenv("BSB_FEDERATION_ORIGIN"))), "/")
	fedOrigin := strings.TrimRight(envOr("BSB_FEDERATION_ORIGIN", pubURL), "/")
	if pubURL == "" {
		pubURL = fedOrigin
	}
	if fedOrigin == "" {
		return Options{}, errors.New("BSB_FEDERATION_ORIGIN or BSB_REBSB_PUBLIC_URL is required for rebsb-bridge mode")
	}
	target := strings.TrimRight(envOr("BSB_FEDERATION_TARGET", "https://bsb.wuyuan.dev"), "/")
	if strings.EqualFold(target, "none") {
		target = ""
	}
	stateDir := envOr("BSB_REBSB_DIR", envOr("BSB_FEDERATION_DIR", "./rebsb-bridge-state"))
	sec, err := strconv.Atoi(envOr("BSB_REBSB_INTERVAL_SECONDS", "120"))
	if err != nil || sec < 10 {
		sec = 120
	}
	sinceMs := DefaultSinceMs
	if rawSince := strings.TrimSpace(os.Getenv("BSB_REBSB_SINCE_MS")); rawSince != "" {
		parsed, sErr := strconv.ParseInt(rawSince, 10, 64)
		if sErr != nil || parsed < 0 {
			return Options{}, fmt.Errorf("invalid BSB_REBSB_SINCE_MS: %q", rawSince)
		}
		sinceMs = parsed
	}
	allowLocal := cfg["mode"] == "test" || cfg["mode"] == "development" || strings.EqualFold(os.Getenv("BSB_REBSB_ALLOW_LOCAL"), "true")
	if token != "" && !ValidMirrorToken(token) && !allowLocal {
		return Options{}, errors.New("BSB_REBSB_TOKEN does not match BilibiliSponsorBlock/server mirror v3 token format")
	}
	return Options{
		PrimaryURL:       primary,
		Token:            token,
		PublicURL:        pubURL,
		Name:             envOr("BSB_REBSB_NAME", envOr("MIRROR_NAME", "ReBSB Federation Bridge")),
		StateDir:         stateDir,
		FederationOrigin: fedOrigin,
		FederationTarget: target,
		Interval:         time.Duration(sec) * time.Second,
		SinceMs:          sinceMs,
		AdvertiseReady:   strings.EqualFold(os.Getenv("BSB_REBSB_ADVERTISE_READY"), "true"),
		AllowLocal:       allowLocal,
	}, nil
}

type Bridge struct {
	opts     Options
	node     NodeIdentity
	journal  *federation.BridgeJournal
	upstream *UpstreamClient
	handler  http.Handler

	syncing  atomic.Bool
	syncNow  chan struct{}
	pruneNow chan struct{}

	mu        sync.Mutex
	phase     string
	cursor    string
	highWater string
	lastError string
	startedAt time.Time
}

func NewBridge(_ context.Context, opts Options) (*Bridge, error) {
	if err := os.MkdirAll(opts.StateDir, 0700); err != nil {
		return nil, err
	}
	// Remove obsolete multi-copy database files from older bridge versions if present.
	for _, legacy := range []string{
		filepath.Join(opts.StateDir, "bridge.sqlite"),
		filepath.Join(opts.StateDir, "bridge.sqlite-wal"),
		filepath.Join(opts.StateDir, "bridge.sqlite-shm"),
		filepath.Join(opts.StateDir, "federation", "journal.sqlite"),
		filepath.Join(opts.StateDir, "federation", "journal.sqlite-wal"),
		filepath.Join(opts.StateDir, "federation", "journal.sqlite-shm"),
	} {
		_ = os.Remove(legacy)
	}

	node, err := LoadOrCreateIdentity(opts.StateDir)
	if err != nil {
		return nil, fmt.Errorf("load mirror identity: %w", err)
	}
	journal, err := federation.OpenBridgeJournal(opts.FederationOrigin, opts.FederationTarget, filepath.Join(opts.StateDir, "federation"), opts.AllowLocal)
	if err != nil {
		return nil, fmt.Errorf("open federation bridge spool: %w", err)
	}
	st := ReadReplicaState(journal)
	phase := "initializing"
	if opts.Token == "" {
		phase = "standby"
	} else if st.Epoch != "" {
		phase = "serving"
	}
	b := &Bridge{
		opts:      opts,
		node:      node,
		journal:   journal,
		upstream:  NewUpstreamClient(opts.PrimaryURL, opts.Token, node, opts.HTTPClient),
		syncNow:   make(chan struct{}, 1),
		pruneNow:  make(chan struct{}, 1),
		phase:     phase,
		cursor:    st.Cursor,
		startedAt: time.Now(),
	}
	journal.SetFeedHook(b.schedulePrune)
	b.handler = b.buildHandler()
	return b, nil
}

func (b *Bridge) Close() error {
	if b == nil || b.journal == nil {
		return nil
	}
	return b.journal.Close()
}

func (b *Bridge) Handler() http.Handler              { return b.handler }
func (b *Bridge) Node() NodeIdentity                 { return b.node }
func (b *Bridge) Journal() *federation.BridgeJournal { return b.journal }

func (b *Bridge) schedulePrune() {
	select {
	case b.pruneNow <- struct{}{}:
	default:
	}
}

func (b *Bridge) PruneOnce(ctx context.Context) (int64, int64, error) {
	return b.journal.PruneSynced(ctx, b.opts.AnnounceClient)
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
}

func (b *Bridge) healthy() bool {
	return b.journal != nil
}

func (b *Bridge) mirrorReportStatus() map[string]any {
	b.mu.Lock()
	defer b.mu.Unlock()
	commit := envOr("BSB_GIT_COMMIT", "unknown")
	var lastErr any
	if b.lastError != "" {
		lastErr = b.lastError
	}
	var cur, water any
	if b.cursor != "" {
		cur = b.cursor
	}
	if b.highWater != "" {
		water = b.highWater
	}
	return map[string]any{
		"protocol":  3,
		"role":      "mirror",
		"enabled":   true,
		"ready":     b.opts.AdvertiseReady,
		"syncing":   b.syncing.Load(),
		"phase":     b.phase,
		"error":     lastErr,
		"cursor":    cur,
		"highWater": water,
		"commit":    commit,
	}
}

func (b *Bridge) buildHandler() http.Handler {
	mux := http.NewServeMux()

	mux.HandleFunc("GET /api/ready", func(w http.ResponseWriter, _ *http.Request) {
		if !b.healthy() {
			writeJSON(w, http.StatusServiceUnavailable, map[string]any{"ready": false})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ready": true})
	})

	mux.HandleFunc("GET /api/status", func(w http.ResponseWriter, _ *http.Request) {
		st := ReadReplicaState(b.journal)
		spool := b.journal.Stats()
		b.mu.Lock()
		phase, water, lastErr := b.phase, b.highWater, b.lastError
		b.mu.Unlock()
		var errVal any
		if lastErr != "" {
			errVal = lastErr
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"mode":             "rebsb-bridge",
			"commit":           envOr("BSB_GIT_COMMIT", "unknown"),
			"uptime":           int64(time.Since(b.startedAt).Seconds()),
			"mirrorId":         b.node.ID,
			"upstreamPrimary":  b.opts.PrimaryURL,
			"sinceMs":          b.opts.SinceMs,
			"federationOrigin": b.journal.Origin(),
			"federationKey":    b.journal.PublicKey(),
			"federationHeight": spool.HeadSeq,
			"federationHeadId": spool.HeadID,
			"ackedHeight":      spool.AckedSeq,
			"stagedEvents":     spool.StagedEvents,
			"emittedObjects":   spool.EmittedObjects,
			"federationTarget": b.journal.TargetPeer(),
			"syncing":          b.syncing.Load(),
			"phase":            phase,
			"epoch":            st.Epoch,
			"cursor":           st.Cursor,
			"highWater":        water,
			"lastSync":         st.LastSync,
			"error":            errVal,
		})
	})

	mux.HandleFunc("GET /api/mirror/status", func(w http.ResponseWriter, _ *http.Request) {
		st := b.mirrorReportStatus()
		st["healthy"] = b.healthy()
		st["lastSuccess"] = ReadReplicaState(b.journal).LastSync
		writeJSON(w, http.StatusOK, st)
	})

	mux.HandleFunc("GET /api/mirror/challenge", func(w http.ResponseWriter, r *http.Request) {
		nonce := r.URL.Query().Get("nonce")
		raw, err := BuildChallengeResponse(b.node, nonce, b.healthy(), b.opts.AdvertiseReady)
		if err != nil {
			http.Error(w, http.StatusText(http.StatusBadRequest), http.StatusBadRequest)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(raw)
	})

	// Transient spool does not retain business report tables; return 501 so the
	// target peer serves reports directly from its own materialized federation journal.
	transientSite := func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusNotImplemented, map[string]any{"error": "transient bridge does not store site data"})
	}
	mux.HandleFunc("GET /api/site", transientSite)
	mux.HandleFunc("GET /api/site/{rest...}", transientSite)

	for _, path := range []string{"/node", "/directory", "/feed", "/segmentStats", "/servers"} {
		mux.Handle("GET /api/federation"+path, b.journal)
	}
	mux.Handle("POST /api/federation/announce", b.journal)

	return httpserver.NormalizeRoute(httpserver.Middleware(mux, httpserver.Options{
		Mode:       "mirror",
		Federation: true,
	}), mux)
}

func (b *Bridge) SyncOnce(ctx context.Context) error {
	if b.opts.Token == "" {
		return nil
	}
	if !b.syncing.CompareAndSwap(false, true) {
		return nil
	}
	defer b.syncing.Store(false)

	err := b.syncInternal(ctx)
	if err != nil && ctx.Err() == nil {
		b.mu.Lock()
		b.lastError = err.Error()
		b.mu.Unlock()
		slog.Warn("ReBSB bridge sync failed", "error", err)
	}
	return err
}

func (b *Bridge) syncInternal(ctx context.Context) error {
	rep, err := b.upstream.Report(ctx, b.opts.Name, b.opts.PublicURL, b.mirrorReportStatus())
	if err != nil {
		return err
	}
	st := ReadReplicaState(b.journal)
	cursor := st.Cursor

	bootstrap := func() error {
		b.mu.Lock()
		b.phase = "restoring"
		b.cursor, b.highWater = "", ""
		b.mu.Unlock()

		snap, sErr := b.upstream.GetSnapshot(ctx)
		if sErr != nil {
			return sErr
		}
		if snap.Epoch != rep.Epoch {
			return fmt.Errorf("snapshot epoch %s does not match reported epoch %s", snap.Epoch, rep.Epoch)
		}
		tmp, tErr := os.CreateTemp(b.opts.StateDir, ".rebsb-snapshot-*.sql.gz")
		if tErr != nil {
			return tErr
		}
		tmpName := tmp.Name()
		defer os.Remove(tmpName)

		hasher := sha256.New()
		dlErr := b.upstream.DownloadSnapshot(ctx, snap.ID, snap.Bytes, io.MultiWriter(tmp, hasher))
		closeErr := tmp.Close()
		if dlErr != nil {
			return dlErr
		}
		if closeErr != nil {
			return closeErr
		}
		if gotSHA := hex.EncodeToString(hasher.Sum(nil)); gotSHA != snap.SHA {
			return fmt.Errorf("snapshot SHA-256 mismatch: got %s, want %s", gotSHA, snap.SHA)
		}
		if err := ImportSnapshotGzip(ctx, b.journal, snap, tmpName, b.opts.SinceMs); err != nil {
			return err
		}
		cursor = snap.Cursor
		b.mu.Lock()
		b.cursor = cursor
		b.mu.Unlock()
		spool := b.journal.Stats()
		slog.Info("ReBSB post-cutoff snapshot staged into transient spool",
			"epoch", snap.Epoch,
			"cursor", cursor,
			"sinceMs", b.opts.SinceMs,
			"federationHeight", spool.HeadSeq,
			"stagedEvents", spool.StagedEvents,
		)
		return nil
	}

	if st.Epoch != rep.Epoch || b.journal.GetSetting("mirror_stats_version") != "1" {
		if err := bootstrap(); err != nil {
			return err
		}
	}

	b.mu.Lock()
	b.phase = "catching-up"
	b.mu.Unlock()

	cursor, err = b.pullIncremental(ctx, rep.Epoch, cursor)
	if errors.Is(err, UpstreamHTTPStatus(http.StatusConflict)) || errors.Is(err, federation.ErrStatsBaseline) || errors.Is(err, errIncrementalGap) {
		if bErr := bootstrap(); bErr != nil {
			return bErr
		}
		cursor, err = b.pullIncremental(ctx, rep.Epoch, cursor)
	}
	if err != nil {
		return err
	}

	if err := b.upstream.Ack(ctx, rep.Epoch, cursor); err != nil {
		return err
	}

	nowISO := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	_ = b.journal.SetSetting("mirror_last_sync", nowISO)
	b.mu.Lock()
	b.cursor = cursor
	b.phase = "serving"
	b.lastError = ""
	b.mu.Unlock()

	_, _ = b.upstream.Report(ctx, b.opts.Name, b.opts.PublicURL, b.mirrorReportStatus())
	if aErr := b.journal.AnnounceToTarget(ctx, b.opts.AnnounceClient); aErr != nil && ctx.Err() == nil {
		slog.Warn("Federation announce to target failed", "target", b.journal.TargetPeer(), "error", aErr)
	}
	b.schedulePrune()
	return nil
}

func (b *Bridge) pullIncremental(ctx context.Context, epoch, cursor string) (string, error) {
	var high string
	var chunkFile *os.File
	defer func() {
		if chunkFile != nil {
			_ = chunkFile.Close()
			_ = os.Remove(chunkFile.Name())
		}
	}()
	var chunkTxID, chunkDigest string
	offset := 0
	lastReport := time.Now()

	for {
		if err := ctx.Err(); err != nil {
			return cursor, err
		}
		if time.Since(lastReport) > 4*time.Minute {
			if _, err := b.upstream.Report(ctx, b.opts.Name, b.opts.PublicURL, b.mirrorReportStatus()); err != nil {
				return cursor, err
			}
			lastReport = time.Now()
		}
		page, err := b.upstream.GetChanges(ctx, epoch, cursor, offset, high)
		if err != nil {
			return cursor, err
		}
		if page.Epoch != epoch || page.HighWater == "" || (high != "" && page.HighWater != high) || len(page.Events) > 100 {
			return cursor, errors.New("invalid incremental changes page")
		}
		high = page.HighWater
		b.mu.Lock()
		b.highWater = high
		b.mu.Unlock()

		if ev := page.Event; ev != nil {
			curNum, e1 := parseSeq(cursor)
			evNum, e2 := parseSeq(ev.Sequence)
			if e1 != nil || e2 != nil || len(page.Events) > 0 || ev.Offset != offset || ev.NextOffset <= offset || len(utf16.Encode([]rune(ev.Chunk)))+offset != ev.NextOffset {
				return cursor, errors.New("invalid chunked incremental event")
			}
			if evNum != curNum+1 {
				return cursor, errIncrementalGap
			}
			if offset == 0 {
				chunkFile, err = os.CreateTemp(b.opts.StateDir, ".rebsb-chunk-*")
				if err != nil {
					return cursor, err
				}
				chunkTxID = ev.Transaction
				chunkDigest = ev.Digest
			}
			if chunkTxID != ev.Transaction || chunkDigest != ev.Digest {
				return cursor, errors.New("chunked transaction changed mid-transfer")
			}
			if _, err := io.WriteString(chunkFile, ev.Chunk); err != nil {
				return cursor, err
			}
			offset = ev.NextOffset
			if !ev.Complete {
				continue
			}
			name := chunkFile.Name()
			if err := chunkFile.Close(); err != nil {
				chunkFile = nil
				_ = os.Remove(name)
				return cursor, err
			}
			chunkFile = nil
			assembled, rErr := os.ReadFile(name)
			_ = os.Remove(name)
			if rErr != nil {
				return cursor, rErr
			}
			ev.Payload = string(assembled)
			page.Events = []ChangeEvent{*ev}
			offset = 0
		}

		if offset != 0 || (len(page.Events) == 0 && cursor != high) {
			return cursor, errIncrementalGap
		}

		highNum, _ := parseSeq(high)
		for _, ev := range page.Events {
			curNum, e1 := parseSeq(cursor)
			evNum, e2 := parseSeq(ev.Sequence)
			if e1 != nil || e2 != nil || evNum > highNum || evNum != curNum+1 {
				return cursor, errIncrementalGap
			}
			if _, err := ApplyTransaction(ctx, b.journal, b.opts.SinceMs, epoch, ev.Sequence, ev.Transaction, ev.Payload, ev.Digest); err != nil {
				return cursor, err
			}
			cursor = ev.Sequence
		}
		b.mu.Lock()
		b.cursor = cursor
		b.mu.Unlock()
		if cursor == high {
			return cursor, nil
		}
	}
}

func (b *Bridge) pruneLoop(ctx context.Context) {
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for ctx.Err() == nil {
		select {
		case <-ctx.Done():
			return
		case <-b.pruneNow:
			// Brief debounce so target finishes committing the /feed page it just fetched.
			select {
			case <-ctx.Done():
				return
			case <-time.After(1500 * time.Millisecond):
			}
		case <-ticker.C:
			if b.journal.Stats().StagedEvents == 0 {
				continue
			}
		}
		if _, _, err := b.PruneOnce(ctx); err != nil && ctx.Err() == nil {
			slog.Debug("Transient spool prune check deferred", "error", err)
		}
	}
}

func (b *Bridge) syncLoop(ctx context.Context) {
	select {
	case <-ctx.Done():
		return
	case <-time.After(500 * time.Millisecond):
	}
	for ctx.Err() == nil {
		err := b.SyncOnce(ctx)
		delay := b.opts.Interval
		if err != nil {
			delay = min(delay, 30*time.Second)
			if errors.Is(err, UpstreamHTTPStatus(http.StatusTooManyRequests)) {
				delay = time.Minute
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
		case <-b.syncNow:
		}
	}
}

func Run(ctx context.Context, host string, cfg map[string]any) error {
	opts, err := OptionsFromEnv(cfg)
	if err != nil {
		return err
	}
	bridge, err := NewBridge(ctx, opts)
	if err != nil {
		return err
	}
	defer bridge.Close()

	listener, err := net.Listen("tcp", net.JoinHostPort(host, fmt.Sprint(cfg["port"])))
	if err != nil {
		return err
	}
	defer listener.Close()

	srv := &http.Server{
		Handler:           bridge.Handler(),
		ConnState:         status.ConnState,
		IdleTimeout:       65 * time.Second,
		ReadHeaderTimeout: 30 * time.Second,
		ReadTimeout:       30 * time.Second,
	}

	syncCtx, stopSync := context.WithCancel(ctx)
	var wg sync.WaitGroup
	wg.Go(func() { bridge.syncLoop(syncCtx) })
	wg.Go(func() { bridge.pruneLoop(syncCtx) })
	defer func() {
		stopSync()
		wg.Wait()
	}()

	failure := make(chan error, 1)
	go func() { failure <- srv.Serve(listener) }()
	slog.Info("ReBSB transient federation bridge started",
		"address", listener.Addr().String(),
		"mirrorId", bridge.Node().ID,
		"sinceMs", opts.SinceMs,
		"federationOrigin", bridge.Journal().Origin(),
		"federationKey", bridge.Journal().PublicKey(),
		"federationTarget", bridge.Journal().TargetPeer(),
		"upstreamPrimary", opts.PrimaryURL,
	)

	select {
	case err := <-failure:
		return err
	case <-ctx.Done():
		grace, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if err := srv.Shutdown(grace); err != nil {
			_ = srv.Close()
			return err
		}
		err := <-failure
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	}
}
