package mirror

import (
	"crypto/ed25519"
	"crypto/x509"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"math"
	"mime"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

type service struct {
	db                                 *sql.DB
	postgres                           bool
	config, collector, reporter, redis object
}

func newService(db *sql.DB, postgres bool, config object) *service {
	status := section(config, "mirrorStatus")
	return &service{db, postgres, config, section(status, "collector"), section(status, "reporter"), section(config, "redis")}
}
func Register(mux *http.ServeMux, db *sql.DB, postgres bool, config map[string]any) {
	s := newService(db, postgres, config)
	mux.HandleFunc("POST /api/mirror/report", s.post)
	mux.HandleFunc("GET /api/mirror/status", s.status)
}
func reply(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}
func fail(w http.ResponseWriter, status int, code string) { reply(w, status, object{"error": code}) }
func (s *service) available(w http.ResponseWriter) bool {
	if s.collector["enabled"] != true {
		fail(w, 404, "collector_disabled")
		return false
	}
	if s.redis["enabled"] != true {
		fail(w, 503, "redis_unavailable")
		return false
	}
	return true
}
func (s *service) bind() string {
	if s.postgres {
		return "$1"
	}
	return "?"
}

var idPattern = regexp.MustCompile(`^[a-zA-Z0-9._:-]{1,128}$`)
var headerPattern = regexp.MustCompile(`^[0-9]{1,16}$`)

func headerInt(raw string) (int64, bool) {
	if !headerPattern.MatchString(raw) {
		return 0, false
	}
	v, e := strconv.ParseInt(raw, 10, 64)
	return v, e == nil && v <= maxSafe
}
func iso(ms int64) string { return time.UnixMilli(ms).UTC().Format("2006-01-02T15:04:05.000Z") }

// Node accepts padded and unpadded standard and URL-safe base64.
func decodeBase64(s string) ([]byte, error) {
	s = strings.Join(strings.Fields(s), "")
	s = strings.NewReplacer("-", "+", "_", "/").Replace(s)
	if strings.Contains(s, "=") {
		return base64.StdEncoding.DecodeString(s)
	}
	return base64.RawStdEncoding.DecodeString(s)
}
func verify(id, ts, seq, sig, key string, body []byte) bool {
	der, e := decodeBase64(key)
	if e != nil {
		return false
	}
	parsed, e := x509.ParsePKIXPublicKey(der)
	if e != nil {
		return false
	}
	pk, ok := parsed.(ed25519.PublicKey)
	signature, e := decodeBase64(sig)
	return ok && e == nil && ed25519.Verify(pk, signatureInput(id, ts, seq, body), signature)
}

// A rate-limited request still consumes its sequence. A single script also prevents
// concurrent collectors from overwriting the most recent report with an older one.
const acceptScript = `local previous = redis.call('GET', KEYS[1])
if previous and tonumber(ARGV[1]) <= tonumber(previous) then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
local count = redis.call('INCR', KEYS[2])
if count == 1 then redis.call('EXPIRE', KEYS[2], 120) end
if count > tonumber(ARGV[3]) then return 2 end
redis.call('SET', KEYS[3], ARGV[5], 'EX', ARGV[4])
return 1`

func (s *service) post(w http.ResponseWriter, r *http.Request) {
	media, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	path, _, _ := strings.Cut(r.RequestURI, "?")
	if path != "/api/mirror/report" || media != "application/json" || r.Body == nil || r.Body == http.NoBody {
		fail(w, 400, "missing_raw_body")
		return
	}
	if !s.available(w) {
		return
	}
	limit := integer(s.collector, "maxBodyBytes", 16384)
	if limit > 100*1024 {
		limit = 100 * 1024
	}
	// JSONBody supplies the original, inflated JSON bytes. Re-encoding the parsed
	// object, or decompressing again, would invalidate an authentic signature.
	raw, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
	if err != nil {
		fail(w, 400, "invalid_report")
		return
	}
	if int64(len(raw)) > limit {
		fail(w, 413, "report_too_large")
		return
	}
	id := r.Header.Get("X-Mirror-ID")
	if !idPattern.MatchString(id) || len(r.Header.Values("X-Mirror-ID")) != 1 {
		fail(w, 400, "invalid_mirror_id")
		return
	}
	ts, seq := r.Header.Get("X-Mirror-Timestamp"), r.Header.Get("X-Mirror-Sequence")
	stamp, ok := headerInt(ts)
	sequence, okSeq := headerInt(seq)
	if !ok || !okSeq || len(r.Header.Values("X-Mirror-Timestamp")) != 1 || len(r.Header.Values("X-Mirror-Sequence")) != 1 {
		fail(w, 400, "invalid_timestamp_or_sequence")
		return
	}
	now := time.Now().UnixMilli()
	if math.Abs(float64(now-stamp)) > float64(integer(s.collector, "clockSkewSeconds", 120))*1000 {
		fail(w, 401, "expired_report")
		return
	}
	if s.db == nil {
		fail(w, 503, "database_unavailable")
		return
	}
	var key string
	err = s.db.QueryRowContext(r.Context(), `SELECT "publicKey" FROM "mirrors" WHERE "mirrorId" = `+s.bind()+` AND "enabled" = 1`, id).Scan(&key)
	if errors.Is(err, sql.ErrNoRows) {
		fail(w, 401, "unknown_mirror")
		return
	}
	if err != nil {
		fail(w, 503, "database_unavailable")
		return
	}
	if len(r.Header.Values("X-Mirror-Signature")) != 1 || !verify(id, ts, seq, r.Header.Get("X-Mirror-Signature"), key, raw) {
		fail(w, 401, "invalid_signature")
		return
	}
	var input object
	if json.Unmarshal(raw, &input) != nil {
		fail(w, 400, "invalid_report")
		return
	}
	report, code := normalize(input, float64(stamp))
	if code != "" {
		fail(w, 400, code)
		return
	}
	stored, err := json.Marshal(object{"acceptedAt": now, "report": report})
	if err != nil {
		fail(w, 500, "invalid_report")
		return
	}
	c, release, err := requestRedis(r.Context(), s.redis)
	if err != nil {
		fail(w, 503, "redis_unavailable")
		return
	}
	defer release()
	keys := []string{"mirror:sequence:" + id, "mirror:rate:" + id + ":" + strconv.FormatInt(now/60000, 10), "mirror:report:" + id}
	result, err := c.Eval(r.Context(), acceptScript, keys, sequence,
		integer(s.collector, "sequenceTtlSeconds", 300), integer(s.collector, "rateLimitPerMinute", 10),
		integer(s.collector, "reportTtlSeconds", 180), stored).Int()
	if err != nil {
		fail(w, 503, "redis_unavailable")
		return
	}
	switch result {
	case 0:
		fail(w, 409, "replayed_report")
	case 2:
		fail(w, 429, "report_rate_limited")
	case 1:
		w.Header().Set("Cache-Control", "no-store")
		reply(w, 202, object{"acceptedAt": iso(now)})
	default:
		fail(w, 503, "redis_unavailable")
	}
}

func publicNode(id, url, raw string, now, ttl int64) object {
	fields := []string{"role", "uptimeSeconds", "dependencies", "data", "resources", "capacity", "traffic"}
	node := pick(nil, fields...)
	node["id"] = id
	node["url"] = url
	node["online"] = false
	node["lastReportAt"] = nil
	node["reportAgeSeconds"] = nil
	var stored object
	if json.Unmarshal([]byte(raw), &stored) != nil || !safe(stored["acceptedAt"]) {
		return node
	}
	report := section(stored, "report")
	stamp, _ := numeric(report["reportedAt"])
	report, code := normalize(report, stamp)
	if code != "" {
		return node
	}
	accepted := int64(stored["acceptedAt"].(float64))
	age := max(int64(0), (now-accepted)/1000)
	node["online"] = age <= ttl
	node["lastReportAt"] = iso(accepted)
	node["reportAgeSeconds"] = age
	for _, k := range fields {
		node[k] = report[k]
	}
	return node
}
func (s *service) status(w http.ResponseWriter, r *http.Request) {
	if !s.available(w) {
		return
	}
	if s.db == nil {
		fail(w, 503, "database_unavailable")
		return
	}
	now := time.Now().UnixMilli()
	ttl := integer(s.collector, "reportTtlSeconds", 180)
	rows, err := s.db.QueryContext(r.Context(), `SELECT "mirrorId", "url" FROM "mirrors" WHERE "enabled" = 1 ORDER BY "displayOrder" ASC, "mirrorId" ASC`)
	if err != nil {
		fail(w, 503, "database_unavailable")
		return
	}
	defer rows.Close()
	nodes := []object{}
	var c *redis.Client
	for rows.Next() {
		var id, url string
		if rows.Scan(&id, &url) != nil {
			fail(w, 503, "database_unavailable")
			return
		}
		if c == nil {
			var release func()
			c, release, err = requestRedis(r.Context(), s.redis)
			if err != nil {
				fail(w, 503, "redis_unavailable")
				return
			}
			defer release()
		}
		raw, err := c.Get(r.Context(), "mirror:report:"+id).Result()
		if err != nil && !errors.Is(err, redis.Nil) {
			fail(w, 503, "redis_unavailable")
			return
		}
		nodes = append(nodes, publicNode(id, url, raw, now, ttl))
	}
	if rows.Err() != nil {
		fail(w, 503, "database_unavailable")
		return
	}
	w.Header().Set("Cache-Control", "public, max-age=15, s-maxage=15")
	reply(w, 200, object{"protocolVersion": 1, "generatedAt": iso(now), "reportTtlSeconds": ttl, "nodes": nodes})
}
