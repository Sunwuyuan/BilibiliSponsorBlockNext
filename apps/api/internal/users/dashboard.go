package users

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"regexp"
	"strconv"
	"sync"
	"time"

	"bsb/goapi/internal/cache"
)

var beijing = time.FixedZone("Asia/Shanghai", 8*3600)
var publicHash = regexp.MustCompile(`^[a-f0-9]{64}$`)
var isoCoverage = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$`)

type dashboard struct {
	api
	community  bool
	enabled    bool
	coverage   string
	started    time.Time
	now        func() time.Time
	mu         sync.Mutex
	pending    map[string]*snapshot
	maxPending int
	slots      chan struct{}
}
type snapshot struct {
	done chan struct{}
	data []byte
	err  error
}
type dashboardQuery struct {
	now            time.Time
	user           string
	year           int
	calendar       bool
	excludedShadow int
}

func registerDashboards(mux *http.ServeMux, a api, cfg map[string]any) {
	switch n := cfg["maxRewardTimePerSegmentInSeconds"].(type) {
	case float64:
		if math.IsNaN(n) || math.IsInf(n, 0) {
			a.reward = 600
		}
	case int:
	default:
		a.reward = 600
	}
	settings, _ := cfg["contributionStats"].(map[string]any)
	coverage, _ := settings["collectionStartedAt"].(string)
	started, err := time.Parse(time.RFC3339Nano, coverage)
	if err != nil {
		started, err = time.Parse("2006-01-02T15:04Z07:00", coverage)
	}
	started = started.Truncate(time.Millisecond)
	enabled := cfg["mode"] != "mirror" && cfg["mode"] != "community-mirror" && cfg["readOnly"] != true && settings["enabled"] == true && err == nil && isoCoverage.MatchString(coverage)
	for _, community := range []bool{false, true} {
		route := "contributionStats"
		capacity, limit := 4, 256
		if community {
			route = "communityStats"
			capacity, limit = 1, 2
		}
		d := &dashboard{api: a, community: community, enabled: enabled, coverage: coverage, started: started, now: time.Now, pending: make(map[string]*snapshot), slots: make(chan struct{}, capacity), maxPending: limit}
		mux.Handle("GET /api/"+route, d)
	}
}

func dashboardError(w http.ResponseWriter, code int, msg string) {
	writeJSON(w, code, map[string]string{"error": msg})
}

func (d *dashboard) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Cloudflare-CDN-Cache-Control", "no-store")
	now := d.now().In(beijing).Truncate(time.Millisecond)
	prefix := "contribution_stats"
	busy := "stats_busy"
	temporary := "stats_temporarily_unavailable"
	if d.community {
		prefix = "community_stats"
		busy = "community_stats_busy"
		temporary = "community_stats_temporarily_unavailable"
	}
	if !d.enabled || d.started.After(now) {
		dashboardError(w, 503, prefix+"_unavailable")
		return
	}
	query := dashboardQuery{now: now, year: now.Year()}
	window := now.Unix() / 300
	end := time.Unix((window+1)*300, 0)
	key := fmt.Sprintf("community.stats.v4.YouTube.%d.%d", window, d.started.UnixMilli())
	if !d.community {
		q := r.URL.Query()
		query.user = q.Get("publicUserID")
		valid := len(q["publicUserID"]) == 1 && publicHash.MatchString(query.user)
		if q.Has("year") {
			s := q.Get("year")
			year, e := strconv.Atoi(s)
			valid = valid && len(q["year"]) == 1 && len(s) == 4 && e == nil && year >= 2020 && year <= now.Year()
			query.year = year
		}
		if q.Has("fields") {
			query.calendar = q.Get("fields") == "calendar"
			valid = valid && len(q["fields"]) == 1 && query.calendar
		}
		if !valid {
			dashboardError(w, 400, "invalid_contribution_query")
			return
		}
		key = fmt.Sprintf("contributions.stats.v7.YouTube.%s.%d.%d.%d", query.user, query.year, window, d.started.UnixMilli())
		if query.calendar {
			key += ".calendar"
		}
	}
	d.mu.Lock()
	s := d.pending[key]
	if s == nil {
		if len(d.pending) >= d.maxPending {
			d.mu.Unlock()
			w.Header().Set("Retry-After", "5")
			dashboardError(w, 503, busy)
			return
		}
		s = &snapshot{done: make(chan struct{})}
		d.pending[key] = s
		go d.load(context.WithoutCancel(r.Context()), s, key, end, query)
	}
	d.mu.Unlock()
	select {
	case <-r.Context().Done():
		return
	case <-s.done:
	}
	if s.err != nil {
		w.Header().Set("Retry-After", "5")
		dashboardError(w, 503, temporary)
		return
	}
	remaining := min(300, int(end.Sub(d.now()).Seconds()))
	if remaining > 0 {
		w.Header().Set("Cache-Control", fmt.Sprintf("public, max-age=%d, s-maxage=%d", min(60, remaining), remaining))
		w.Header().Set("Cloudflare-CDN-Cache-Control", fmt.Sprintf("public, max-age=%d, must-revalidate", remaining))
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_, _ = w.Write(s.data)
}

func (d *dashboard) load(parent context.Context, s *snapshot, key string, end time.Time, q dashboardQuery) {
	defer func() {
		d.mu.Lock()
		delete(d.pending, key)
		close(s.done)
		d.mu.Unlock()
	}()
	ctx, cancel := context.WithTimeout(parent, 30*time.Second)
	defer cancel()
	store := cache.FromContext(ctx)
	if data, err := store.Get(ctx, key); err == nil && json.Valid(data) {
		s.data = data
		return
	}
	select {
	case d.slots <- struct{}{}:
		defer func() { <-d.slots }()
	default:
		s.err = fmt.Errorf("statistics reader limit reached")
		return
	}
	if d.postgres {
		pool := d.db.Stats()
		if pool.MaxOpenConnections > 0 && pool.InUse >= pool.MaxOpenConnections {
			s.err = fmt.Errorf("database pool exhausted")
			return
		}
	}
	result, err := d.read(ctx, q)
	if err != nil {
		s.err = err
		return
	}
	s.data, s.err = json.Marshal(result)
	ttl := end.Sub(d.now()).Truncate(time.Second)
	if s.err == nil && ttl > 0 {
		_ = store.Set(ctx, key, s.data, ttl)
	}
}

type record = map[string]any
type queryer interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}
type reader struct {
	*dashboard
	ctx   context.Context
	conn  queryer
	daily string
}

func (d *dashboard) read(ctx context.Context, q dashboardQuery) (record, error) {
	if !d.community {
		excluded, err := d.excludedShadow(ctx, q.user)
		if err != nil {
			return nil, err
		}
		q.excludedShadow = excluded
	}
	r := reader{dashboard: d, ctx: ctx, conn: d.db, daily: `privateDB."segment_daily_stats"`}
	var tx *sql.Tx
	if d.postgres {
		var err error
		tx, err = d.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true})
		if err != nil {
			return nil, err
		}
		defer tx.Rollback()
		if _, err = tx.ExecContext(ctx, `SET LOCAL statement_timeout = '3s'`); err != nil {
			return nil, err
		}
		r.conn = tx
		r.daily = `private."segment_daily_stats"`
	}
	var result record
	var err error
	if d.community {
		result, err = r.communityStats(q)
	} else {
		result, err = r.contributionStats(q)
	}
	if err == nil && tx != nil {
		err = tx.Commit()
	}
	return result, err
}

// Queries provide the JSON field names and cast aggregates to portable numeric types.
func (r reader) rows(query string, args ...any) ([]record, error) {
	rows, err := r.conn.QueryContext(r.ctx, r.bind(query), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	columns, err := rows.ColumnTypes()
	if err != nil {
		return nil, err
	}
	result := []record{}
	values := make([]any, len(columns))
	dest := make([]any, len(columns))
	for i, col := range columns {
		// lib/pq supplies NUMERIC as text bytes. Legacy schema migrations use
		// NUMERIC for integers including views, timestamps and video part numbers.
		if r.postgres && col.DatabaseTypeName() == "NUMERIC" {
			dest[i] = new(sql.NullFloat64)
		} else {
			dest[i] = &values[i]
		}
	}
	for rows.Next() {
		if err := rows.Scan(dest...); err != nil {
			return nil, err
		}
		row := record{}
		for i, col := range columns {
			v := values[i]
			if n, ok := dest[i].(*sql.NullFloat64); ok && n.Valid {
				v = n.Float64
			}
			if b, ok := v.([]byte); ok {
				v = string(b)
			}
			row[col.Name()] = v
		}
		result = append(result, row)
	}
	return result, rows.Err()
}

func (r reader) one(query string, args ...any) (record, error) {
	rows, err := r.rows(query, args...)
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, sql.ErrNoRows
	}
	return rows[0], nil
}
func day(t time.Time) string { return t.In(beijing).Format(time.DateOnly) }
func midnight(t time.Time) time.Time {
	t = t.In(beijing)
	return time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, beijing)
}
func generated(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }
