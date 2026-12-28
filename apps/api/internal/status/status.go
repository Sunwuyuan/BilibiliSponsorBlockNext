package status

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"math"
	"net"
	"net/http"
	"os"
	"os/exec"
	"runtime"
	"runtime/debug"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"bsb/goapi/internal/cache"
	"bsb/goapi/internal/status/metrics"
)

type object = map[string]any

func section(c object, k string) object { v, _ := c[k].(map[string]any); return v }
func text(c object, k string) string    { v, _ := c[k].(string); return v }
func number(c object, k string, d float64) float64 {
	switch v := c[k].(type) {
	case float64:
		return v
	case int:
		return float64(v)
	case json.Number:
		if n, e := v.Float64(); e == nil {
			return n
		}
	}
	return d
}

var started = time.Now()
var connections atomic.Int64

// ConnState can be assigned to http.Server.ConnState to count open HTTP connections.
func ConnState(_ net.Conn, s http.ConnState) {
	switch s {
	case http.StateNew:
		connections.Add(1)
	case http.StateClosed, http.StateHijacked:
		connections.Add(-1)
	}
}

type database struct {
	db *sql.DB
}

func (d *database) query(ctx context.Context, query string, dest any, args ...any) error {
	if d.db == nil {
		return errors.New("database unavailable")
	}
	return d.db.QueryRowContext(ctx, query, args...).Scan(dest)
}
func (d *database) stats() object {
	stats := poolStats(d.db)
	if replica := metrics.Replica(d.db); replica != nil {
		stats["replica"] = poolStats(replica)
	}
	return stats
}
func poolStats(db *sql.DB) object {
	var s sql.DBStats
	if db != nil {
		s = db.Stats()
	}
	latency := metrics.PostgresSnapshot(db)
	return object{
		"activeRequests": s.InUse,
		"avgReadTime":    latency.ReadMS,
		"avgFailedTime":  latency.FailedMS,
		"avgWriteTime":   latency.WriteMS,
		"pool":           object{"total": s.OpenConnections, "idle": s.Idle, "waitCount": s.WaitCount, "waitDurationMs": s.WaitDuration.Milliseconds()},
	}
}

type service struct {
	config          object
	public, private database
	postgres        bool
	role, commit    string
	redisConfig     object
	mux             *http.ServeMux
}

func Register(mux *http.ServeMux, db, privateDB *sql.DB, postgres bool, config map[string]any) {
	s := &service{public: database{db: db}, private: database{db: privateDB}, postgres: postgres, config: config, role: "primary", commit: os.Getenv("BSB_GIT_COMMIT")}
	switch mode := text(config, "mode"); mode {
	case "mirror", "community-mirror":
		s.role = mode
	case "development", "test":
		s.commit = mode
	}
	if s.commit == "" {
		s.commit = "unknown"
		if info, ok := debug.ReadBuildInfo(); ok {
			for _, setting := range info.Settings {
				if setting.Key == "vcs.revision" {
					s.commit = setting.Value
					break
				}
			}
		}
	}
	s.redisConfig = section(config, "redis")
	s.mux = mux
	mux.HandleFunc("GET /api/status", s.status)
	mux.HandleFunc("GET /api/status/{value}", s.status)
	mux.HandleFunc("GET /api/ready", s.ready)
	mux.HandleFunc("GET /api/capabilities", s.capabilities)
	registerOTA(mux, section(config, "ota"))
}
func jsonResponse(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}
func (s *service) setting(ctx context.Context, key string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	var value string
	err := s.public.query(ctx, "SELECT value FROM config WHERE key = $1", &value, key)
	return value, err
}
func (s *service) status(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	values := object{"role": s.role, "startTime": start.UnixMilli(), "uptime": time.Since(started).Seconds(), "connections": connections.Load(), "commit": s.commit, "db": -1}
	if v, err := s.setting(r.Context(), "version"); err == nil {
		values["processTime"] = time.Since(start).Milliseconds()
		n, err := strconv.ParseFloat(v, 64)
		values["db"] = nil
		if err == nil && !math.IsNaN(n) && !math.IsInf(n, 0) {
			values["db"] = n
		}
	}
	if s.role == "primary" {
		host, _ := os.Hostname()
		values["hostname"] = host
		values["loadavg"] = loadAvg()
		values["redisProcessTime"] = 0
		if s.redisConfig["enabled"] == true {
			start := time.Now()
			count, err := redisProbe(r.Context(), true)
			if err != nil {
				values["statusRequests"] = -1
				values["redisProcessTime"] = -1
			} else {
				values["statusRequests"] = count
				values["redisProcessTime"] = time.Since(start).Milliseconds()
			}
		}
		values["redisStats"] = redisStats(r.Context())
		if s.postgres {
			values["postgresStats"] = s.public.stats()
			values["postgresPrivateStats"] = s.private.stats()
		}
	}
	if key := r.PathValue("value"); key != "" {
		v, ok := values[key]
		if !ok {
			if s.role != "primary" && key != "processTime" {
				http.NotFound(w, r)
			}
			return
		}
		// Express sends the JSON-encoded scalar as a string response.
		b, _ := json.Marshal(v)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write(b)
		return
	}
	jsonResponse(w, 200, values)
}
func loadAvg() any {
	b, err := os.ReadFile("/proc/loadavg")
	if err != nil && runtime.GOOS == "darwin" {
		b, err = exec.Command("/usr/sbin/sysctl", "-n", "vm.loadavg").Output()
		b = []byte(strings.Trim(string(b), "{} \n"))
	}
	if err != nil {
		return nil
	}
	fields := strings.Fields(string(b))
	if len(fields) < 3 {
		return nil
	}
	five, _ := strconv.ParseFloat(fields[1], 64)
	fifteen, _ := strconv.ParseFloat(fields[2], 64)
	return []float64{five, fifteen}
}

func (s *service) ready(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), time.Second)
	defer cancel()
	results := make(chan error, 3)
	checks := 2
	for _, d := range []*database{&s.public, &s.private} {
		go func(d *database) { var v int; results <- d.query(ctx, "SELECT 1 AS ready", &v) }(d)
	}
	if s.redisConfig["enabled"] == true {
		checks++
		go func() { _, err := redisProbe(ctx, false); results <- err }()
	}
	for i := 0; i < checks; i++ {
		select {
		case err := <-results:
			if err == nil {
				continue
			}
		case <-ctx.Done():
		}
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte("Internal Server Error"))
		return
	}
	maxLatency := number(s.config, "maxResponseTime", 1000)
	memory := cache.FromContext(ctx).MemoryStats()
	if float64(memory.Size) < float64(memory.Capacity)*.8 {
		maxLatency = math.Max(maxLatency, number(s.config, "maxResponseTimeWhileLoadingCache", 2000))
	}
	limit := number(section(s.config, "postgres"), "maxActiveRequests", 0)
	redisLimit := number(s.redisConfig, "maxConnections", 15000)
	redis := metrics.RedisSnapshot()
	redisBusy := s.redisConfig["enabled"] == true && ((redisLimit > 0 && float64(redis.Active) >= redisLimit*.8) || (redis.Active > 0 && redis.ReadMS >= maxLatency))
	poolBusy := func(db *sql.DB) bool {
		if db == nil {
			return false
		}
		replica := metrics.Replica(db)
		inUse := db.Stats().InUse
		if replica != nil {
			inUse += replica.Stats().InUse
		}
		return (limit > 0 && float64(inUse) >= limit*.8) || metrics.PostgresSnapshot(db).ReadMS >= maxLatency || (replica != nil && metrics.PostgresSnapshot(replica).ReadMS >= maxLatency)
	}
	databaseBusy := s.postgres && (poolBusy(s.public.db) || poolBusy(s.private.db))
	if redisBusy || databaseBusy || float64(connections.Load()) >= number(s.config, "maxConnections", 100) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte("Internal Server Error"))
		return
	}
	_, _ = w.Write([]byte("OK"))
}

func (s *service) capabilities(w http.ResponseWriter, r *http.Request) {
	maxAge := number(section(s.config, "mirror"), "maxStalenessSeconds", 300)
	heartbeat := object{"updatedAt": nil, "ageSeconds": nil, "stale": nil, "maxStalenessSeconds": maxAge}
	if raw, err := s.setting(r.Context(), "mirrorHeartbeat"); err == nil {
		if ms, err := strconv.ParseInt(raw, 10, 64); err == nil && ms > 0 && ms <= 253402300799999 {
			age := max(int64(0), (time.Now().UnixMilli()-ms)/1000)
			heartbeat["updatedAt"] = time.UnixMilli(ms).UTC().Format("2006-01-02T15:04:05.000Z")
			heartbeat["ageSeconds"] = age
			heartbeat["stale"] = float64(age) > maxAge
		}
	}
	policy, source := "upstream-only", "replica"
	primary := s.role == "primary"
	if primary {
		policy, source = "local", "authoritative"
	}
	post, _ := http.NewRequest(http.MethodPost, "/api/cidReplacement", nil)
	_, pattern := s.mux.Handler(post)
	reporting := pattern == "POST /api/cidReplacement" && primary && s.config["readOnly"] != true && section(s.config, "cidReplacement")["enabled"] != false && s.redisConfig["enabled"] == true && s.public.db != nil && (s.postgres || s.sqliteAtomic(r.Context()))
	w.Header().Set("Cache-Control", "no-store")
	jsonResponse(w, 200, object{
		"apiVersion": 1, "role": s.role, "readOnly": !primary,
		"writePolicy": policy, "dataSource": source, "heartbeat": heartbeat,
		"cidReplacement": object{
			"reporting": reporting, "endpoint": "/api/cidReplacement",
			"requiresVIP": true, "singlePartOnly": true,
		},
	})
}

func (s *service) sqliteAtomic(ctx context.Context) bool {
	ctx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	conn, err := s.public.db.Conn(ctx)
	if err != nil {
		return false
	}
	defer conn.Close()
	var count int
	if err := conn.QueryRowContext(ctx, "SELECT count(*) FROM pragma_database_list WHERE name IN ('main','privateDB') AND file <> ''").Scan(&count); err != nil || count != 2 {
		return false
	}
	for _, q := range []string{"PRAGMA main.journal_mode", "PRAGMA privateDB.journal_mode"} {
		var mode string
		if conn.QueryRowContext(ctx, q).Scan(&mode) != nil {
			return false
		}
		switch mode {
		case "delete", "truncate", "persist":
		default:
			return false
		}
	}
	return true
}
