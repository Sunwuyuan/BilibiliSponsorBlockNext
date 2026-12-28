package cid

import (
	"bsb/goapi/internal/cache"
	"bsb/goapi/internal/identity"
	"bsb/goapi/internal/limits"
	"bsb/goapi/internal/status/metrics"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode"
	"unicode/utf16"
)

const algorithm = "bili-cid-migration-v5-semantic-skip"

var bvid = regexp.MustCompile(`^BV[0-9A-Za-z]{10}$`)
var cidDigits = regexp.MustCompile(`^[1-9][0-9]{0,15}$`)

func validCID(s string) bool {
	if !cidDigits.MatchString(s) {
		return false
	}
	_, err := strconv.ParseUint(s, 10, 53)
	return err == nil
}

func cachedValue(directory, key string) json.RawMessage {
	hash := sha256.Sum256([]byte(key))
	f, err := os.OpenFile(filepath.Join(directory, hex.EncodeToString(hash[:])+".json"), os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil
	}
	defer f.Close()
	stat, err := f.Stat()
	now := time.Now()
	const max = 1 << 20
	if err != nil || !stat.Mode().IsRegular() || stat.Size() > max || !stat.ModTime().After(now) {
		return nil
	}
	data, err := io.ReadAll(io.LimitReader(f, max+1))
	if err != nil || len(data) > max {
		return nil
	}
	var entry struct {
		ExpiresAt int64
		Value     json.RawMessage
	}
	if json.Unmarshal(data, &entry) != nil || entry.ExpiresAt <= now.UnixMilli() {
		return nil
	}
	return entry.Value
}

func readCachedReport(directory, video, old, next string) json.RawMessage {
	key := strings.Join([]string{"cidMigration.result", algorithm, video, old, next}, ".")
	value := cachedValue(directory, key)
	var report struct{ VideoID, OldCid, NewCid, Status, Algorithm string }
	if json.Unmarshal(value, &report) != nil || report.VideoID != video || report.OldCid != old || report.NewCid != next || report.Algorithm != algorithm || (report.Status != "rejected" && report.Status != "inconclusive") {
		return nil
	}
	return value
}

type service struct {
	db            *sql.DB
	postgres      bool
	config        map[string]any
	cache         diskCache
	sourceFactory sourceFactory
}

func Register(mux *http.ServeMux, db, privateDB *sql.DB, postgres bool, config map[string]any) {
	register(mux, db, postgres, config, newUpstream)
}
func register(mux *http.ServeMux, db *sql.DB, postgres bool, config map[string]any, source sourceFactory) {
	directory := "./databases/cache/cid"
	maxBytes, maxEntries := 256*1024*1024, 4096
	if c, ok := config["cidReplacement"].(map[string]any); ok {
		if path, ok := c["cacheDirectory"].(string); ok && path != "" {
			directory = path
		}
		maxBytes = integer(c["cacheMaxBytes"], maxBytes)
		maxEntries = integer(c["cacheMaxEntries"], maxEntries)
	}
	s := service{db, postgres, config, diskCache{directory, int64(maxBytes), maxEntries}, source}
	cidConfig, _ := config["cidReplacement"].(map[string]any)
	if config["readOnly"] != true && cidConfig["enabled"] != false && maxBytes > 0 && maxEntries > 0 {
		s.cache.start()
	}
	post := limits.AuthenticatedCIDPost(http.HandlerFunc(s.post), config)
	vipQuery := `SELECT COUNT(*) FROM "vipUsers" WHERE "userID" = $1`
	if postgres {
		vipQuery = strings.Replace(vipQuery, `FROM "`, `FROM public."`, 1)
	}
	auth := func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "application/json")
		var body map[string]json.RawMessage
		var supplied bool
		bodyID := ""
		if r.Method == "POST" {
			contentType, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
			if r.Body != nil && contentType == "application/json" {
				raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 100<<10))
				if err == nil && json.Unmarshal(raw, &body) != nil {
					body = nil
				}
			}
			if value, ok := body["userID"]; ok {
				supplied = true
				_ = json.Unmarshal(value, &bodyID)
			}
		}
		headers := r.Header.Values("Authorization")
		id := ""
		if len(headers) == 1 {
			scheme, value, found := strings.Cut(headers[0], " ")
			if found && strings.EqualFold(scheme, "Bearer") {
				id = value
			}
		}
		badHeader := len(headers) > 0 && (strings.IndexFunc(id, func(c rune) bool { return unicode.IsSpace(c) || c == '\ufeff' }) >= 0 || supplied && bodyID != id)
		if len(headers) == 0 {
			id = bodyID
		}
		if strings.TrimSpace(id) == "" || len(utf16.Encode([]rune(id))) > 256 || badHeader {
			fail(w, 403, "vip_required")
			return
		}
		var count int
		if db == nil || db.QueryRowContext(r.Context(), vipQuery, identity.Hash(id, 5000)).Scan(&count) != nil {
			fail(w, 503, "authorization_unavailable")
			return
		}
		if count == 0 {
			fail(w, 403, "vip_required")
			return
		}
		if r.Method == "POST" {
			delete(body, "userID")
			ctx := context.WithValue(r.Context(), bodyKey{}, body)
			rc, _ := config["redis"].(map[string]any)
			if rc["enabled"] == true && metrics.RedisClient(ctx) == nil {
				store, err := cache.New(config)
				if err != nil {
					fail(w, 503, "redis_unavailable")
					return
				}
				defer store.Close()
				store.Wrap(post).ServeHTTP(w, r.WithContext(ctx))
				return
			}
			post.ServeHTTP(w, r.WithContext(ctx))
			return
		}
		q, err := url.ParseQuery(r.URL.RawQuery)
		video, old, next := q.Get("videoID"), q.Get("oldCid"), q.Get("newCid")
		if err != nil || len(q) != 3 || len(q["videoID"]) != 1 || len(q["oldCid"]) != 1 || len(q["newCid"]) != 1 || !bvid.MatchString(video) || !validCID(old) || !validCID(next) || old == next {
			fail(w, 400, "invalid_cid_report")
			return
		}
		result, err := s.latest(r.Context(), video, old, next)
		if errors.Is(err, sql.ErrNoRows) {
			if cached := readCachedReport(directory, video, old, next); cached != nil {
				_, _ = w.Write(cached)
				return
			}
			fail(w, 404, "cid_report_not_found")
			return
		}
		if err != nil {
			fail(w, 500, "cid_report_failed")
			return
		}
		_ = json.NewEncoder(w).Encode(result)
	}
	mux.HandleFunc("GET /api/cidReplacement", auth)
	mux.HandleFunc("POST /api/cidReplacement", auth)
}

func fail(w http.ResponseWriter, status int, reason string) {
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": reason})
}

type bodyKey struct{}

func (s service) latest(ctx context.Context, video, old, next string) (map[string]any, error) {
	const logQuery = `SELECT "id","duration","algorithm","migratedAt","evidence","segments" FROM "cidMigrationLog" WHERE "videoID"=$1 AND "oldCid"=$2 AND "newCid"=$3 ORDER BY "migratedAt" DESC,"id" DESC LIMIT 1`
	var migrationID, version string
	var duration float64
	var checked int64
	var evidence, segments []byte
	err := s.db.QueryRowContext(ctx, logQuery, video, old, next).Scan(&migrationID, &duration, &version, &checked, &evidence, &segments)
	if err != nil {
		return nil, err
	}
	var summary struct{ SegmentChecks []struct{ Status string } }
	if json.Unmarshal(evidence, &summary) != nil || !json.Valid(segments) {
		return nil, errors.New("invalid migration log")
	}
	reason := "segments_migrated"
	for _, c := range summary.SegmentChecks {
		if c.Status != "accepted" {
			reason = "segments_partially_migrated"
			break
		}
	}
	return map[string]any{"videoID": video, "oldCid": old, "newCid": next, "status": "migrated", "reason": reason, "duration": duration, "algorithm": version, "checkedAt": checked, "retryAfter": 0, "migrationId": migrationID, "migratedSegments": json.RawMessage(segments), "evidence": json.RawMessage(evidence)}, nil
}
