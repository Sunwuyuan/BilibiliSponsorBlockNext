package cid

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"regexp"
	"strings"
	"time"

	"bsb/goapi/internal/status/metrics"
	"github.com/google/uuid"
)

func (s service) post(w http.ResponseWriter, r *http.Request) {
	_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(90 * time.Second))
	body, _ := r.Context().Value(bodyKey{}).(map[string]json.RawMessage)
	var video, old, next string
	if len(body) != 3 || json.Unmarshal(body["videoID"], &video) != nil || json.Unmarshal(body["oldCid"], &old) != nil || json.Unmarshal(body["newCid"], &next) != nil || !bvid.MatchString(video) || !validCID(old) || !validCID(next) || old == next || r.URL.RawQuery != "" {
		fail(w, 400, "invalid_cid_report")
		return
	}
	result, err := s.report(r.Context(), video, old, next)
	if err != nil {
		var e reportError
		if errors.As(err, &e) {
			if e.status == 429 || e.status == 503 {
				w.Header().Set("Retry-After", "10")
			}
			fail(w, e.status, e.reason)
		} else {
			log.Printf("CID report failed for %s: %v", video, err)
			fail(w, 500, "cid_report_failed")
		}
		return
	}
	_ = json.NewEncoder(w).Encode(result)
}

func (s service) storageSupported(ctx context.Context) bool {
	if s.db == nil {
		return false
	}
	if s.postgres {
		return true
	}
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return false
	}
	defer tx.Rollback()
	return durableSQLite(ctx, tx) == nil
}

type history struct {
	channel, title string
	published      float64
}

func (s service) history(ctx context.Context, video, old string) (history, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT "cid","part","channelID","title","published" FROM "videoInfo" WHERE "videoID"=$1`, video)
	var h history
	if err != nil {
		return h, err
	}
	defer rows.Close()
	var found, multiple bool
	for rows.Next() {
		var id string
		var part int
		var channel, title sql.NullString
		var published sql.NullFloat64
		if err := rows.Scan(&id, &part, &channel, &title, &published); err != nil {
			return h, err
		}
		if id == old && part == 1 {
			h = history{channel.String, title.String, published.Float64}
			found = true
		}
		multiple = multiple || part != 1
	}
	if err := rows.Err(); err != nil {
		return h, err
	}
	if !found {
		return h, reportError{422, "unknown_old_cid"}
	}
	if multiple {
		return h, reportError{422, "historical_multipart_video"}
	}
	return h, nil
}

var safeReason = regexp.MustCompile(`^[a-z][a-z0-9_]{0,70}$`)

func previewReason(err error) string {
	if safeReason.MatchString(err.Error()) {
		return err.Error()
	}
	return "preview_unavailable"
}

type previewError struct{ reason string }

func (e previewError) Error() string { return e.reason }

func (s service) report(ctx context.Context, video, old, next string) (any, error) {
	if s.config["readOnly"] == true || s.config["mode"] == "community-mirror" || s.config["mode"] == "mirror" {
		return nil, reportError{405, "read_only"}
	}
	settings, _ := s.config["cidReplacement"].(map[string]any)
	if settings["enabled"] == false {
		return nil, reportError{503, "cid_replacement_disabled"}
	}
	if !s.storageSupported(ctx) {
		return nil, reportError{503, "persistent_storage_required"}
	}
	snapshot, err := candidates(ctx, s.db, video, old, next, false)
	if err != nil {
		return nil, err
	}
	sourceCount := 0
	for _, s := range snapshot {
		if s.CID == old && s.Ported == 0 {
			sourceCount++
		}
	}
	previous, err := s.latest(ctx, video, old, next)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	if previous != nil && sourceCount == 0 {
		var moved []migratedSegment
		if err := json.Unmarshal(previous["migratedSegments"].(json.RawMessage), &moved); err != nil {
			return nil, err
		}
		if err = invalidate(ctx, video, old, next, moved); err != nil {
			return nil, err
		}
		return previous, nil
	}
	hash := snapshotHash(snapshot)
	if data := readCachedReport(s.cache.dir, video, old, next); data != nil && hash != "" {
		var cached struct {
			RetryAfter            int64
			CandidateSnapshotHash string
		}
		if json.Unmarshal(data, &cached) == nil && cached.RetryAfter > time.Now().UnixMilli() && cached.CandidateSnapshotHash == hash {
			return data, nil
		}
	}
	history, err := s.history(ctx, video, old)
	if err != nil {
		return nil, err
	}
	if sourceCount == 0 {
		return nil, reportError{422, "no_source_segments"}
	}
	if len(snapshot) > 500 {
		return nil, reportError{422, "too_many_segments"}
	}
	rc, _ := s.config["redis"].(map[string]any)
	if rc["enabled"] != true {
		return nil, reportError{503, "redis_unavailable"}
	}
	client := metrics.RedisClient(ctx)
	if client == nil {
		client, err = reportRedis(s.config)
		if err != nil {
			return nil, err
		}
		defer client.Close()
	}
	w, err := acquire(ctx, client)
	if err != nil {
		return nil, err
	}
	defer w.release()
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	ctx = context.WithValue(ctx, budgetKey{}, &reportBudget{db: client})
	up := s.sourceFactory(s.config, client)
	result := map[string]any{"videoID": video, "oldCid": old, "newCid": next, "algorithm": algorithm, "duration": 0, "evidence": nil, "candidateSnapshotHash": hash}
	var evidence map[string]any
	finish := func(status, reason string) (any, error) {
		ttl := 10 * time.Minute
		if status == "rejected" {
			ttl = 24 * time.Hour
		}
		now := time.Now()
		result["status"], result["reason"], result["checkedAt"], result["retryAfter"] = status, reason, now.UnixMilli(), now.Add(ttl).UnixMilli()
		if evidence != nil {
			evidence["downloadedBytes"] = up.bytesRead()
		}
		s.cache.set(strings.Join([]string{"cidMigration.result", algorithm, video, old, next}, "."), result, ttl)
		return result, nil
	}
	pages, err := up.pages(ctx, video)
	if err != nil {
		return finish("inconclusive", previewReason(err))
	}
	for _, p := range pages {
		if _, err = s.db.ExecContext(ctx, `INSERT INTO "videoInfo" ("videoID","cid","channelID","title","part","partTitile","published") VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT ("videoID","cid") DO NOTHING`, video, p.CID.String(), history.channel, history.title, p.Page, p.Part, history.published); err != nil {
			return nil, err
		}
	}
	if len(pages) != 1 || pages[0].Page != 1 {
		return finish("rejected", "multipart_video")
	}
	page := pages[0]
	if page.CID.String() != next {
		return finish("rejected", "new_cid_not_current")
	}
	result["duration"] = page.Duration
	loaded := map[string]Fingerprint{}
	load := func(ctx context.Context, id string) (Fingerprint, error) {
		if p, ok := loaded[id]; ok {
			return p, nil
		}
		p, ok := CachedFingerprint(s.cache.dir, video, id, page.Duration)
		if !ok {
			p, err = up.fingerprint(ctx, video, id, page.Duration)
			if err != nil {
				return Fingerprint{}, previewError{previewReason(err)}
			}
			if !validPreview(p) {
				return Fingerprint{}, previewError{"insufficient_previews"}
			}
			s.cache.set("cidMigration.preview.bili-preview-v2-lanczos."+video+"."+id, p, 7*24*time.Hour)
		}
		loaded[id] = p
		return p, nil
	}
	proof := map[string]any{}
	moved, checks, err := selectSegments(ctx, s.db, video, old, next, page.Duration, snapshot, load, proof)
	if len(proof) > 0 {
		evidence = proof
		result["evidence"] = evidence
	}
	if err != nil {
		var pe previewError
		if errors.As(err, &pe) {
			return finish("inconclusive", pe.reason)
		}
		switch err.Error() {
		case "unsupported_duration", "too_many_origins":
			return finish("inconclusive", err.Error())
		case "duration_mismatch", "segment_out_of_bounds":
			return finish("rejected", err.Error())
		}
		return nil, err
	}
	if len(moved) == 0 {
		failed := checks[0].Decision
		for _, c := range checks {
			if c.Status == "inconclusive" {
				failed = c.Decision
				break
			}
		}
		return finish(failed.Status, failed.Reason)
	}
	latest, err := up.pages(ctx, video)
	if err != nil {
		return finish("inconclusive", previewReason(err))
	}
	if len(latest) != 1 || latest[0].Page != 1 || latest[0].CID != page.CID || latest[0].Duration != page.Duration {
		return finish("inconclusive", "video_changed_during_verification")
	}
	if err = w.owned(ctx); err != nil {
		return nil, err
	}
	evidence["downloadedBytes"] = up.bytesRead()
	raw, err := json.Marshal(evidence)
	if err != nil {
		return nil, err
	}
	m := migration{uuid.NewString(), video, old, next, time.Now().UnixMilli(), page.Duration, raw, moved}
	if err = commitMigration(ctx, s.db, s.postgres, m, snapshot, w.owned); err != nil {
		if err.Error() == "cid_migration_snapshot_changed" {
			return nil, reportError{409, "segments_changed_during_verification"}
		}
		return nil, err
	}
	if err = invalidate(ctx, video, old, next, moved); err != nil {
		return nil, err
	}
	result["status"], result["reason"] = "migrated", "segments_migrated"
	if len(moved) != sourceCount {
		result["reason"] = "segments_partially_migrated"
	}
	result["migrationId"], result["migratedSegments"], result["retryAfter"], result["checkedAt"] = m.ID, moved, 0, m.At
	return result, nil
}
