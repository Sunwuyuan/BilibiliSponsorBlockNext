package site

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	_ "github.com/lib/pq"
	"io"
	"maps"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"bsb/goapi/internal/federation"
)

func (s server) daysSaved(w http.ResponseWriter, r *http.Request) error {
	v, err := cached(s, "daysSaved", time.Hour, func() (string, error) {
		var n sql.NullFloat64
		err := s.db.QueryRowContext(r.Context(), `SELECT sum(("endTime"-"startTime")/86400.0*views) FROM "sponsorTimes" WHERE "shadowHidden"!=1`).Scan(&n)
		if err != nil {
			return "", err
		}
		v := "0"
		if n.Valid {
			v = fmt.Sprintf("%.2f", n.Float64)
		}
		return v, nil
	})
	if err != nil {
		return err
	}
	return send(w, 200, object{"daysSaved": v})
}

func archiveSnapshot(ctx context.Context, db *sql.DB) (object, error) {
	var b []byte
	err := db.QueryRowContext(ctx, `SELECT payload || jsonb_build_object(
 'activity',coalesce((SELECT jsonb_agg(payload ORDER BY date) FROM stats_daily),'[]'),
 'skipSnapshots',coalesce((SELECT jsonb_agg(payload ORDER BY source_updated_at) FROM stats_hourly_snapshot),'[]'))
 FROM stats_state WHERE id=1`).Scan(&b)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var doc object
	err = json.Unmarshal(b, &doc)
	return doc, err
}

type snapshotFile struct {
	sync.Mutex
	info os.FileInfo
	doc  object
}

func (f *snapshotFile) read(path string) (object, error) {
	f.Lock()
	defer f.Unlock()
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if f.info != nil && os.SameFile(info, f.info) && info.Size() == f.info.Size() && info.ModTime().Equal(f.info.ModTime()) {
		return f.doc, nil
	}
	var doc object
	decoder := json.NewDecoder(file)
	if err := decoder.Decode(&doc); err != nil {
		return nil, err
	}
	if err := decoder.Decode(new(json.RawMessage)); err != io.EOF {
		return nil, fmt.Errorf("unexpected trailing data in statistics file")
	}
	f.doc, f.info = doc, info
	return doc, nil
}

func (s server) snapshot(ctx context.Context) (object, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	path := os.Getenv("STATS_DATA_FILE")
	if path == "" {
		return nil, nil
	}
	doc, err := s.file.read(path)
	if errors.Is(err, os.ErrNotExist) {
		database := os.Getenv("ANALYTICS_DB_NAME")
		if database == "" {
			return nil, nil
		}
		return readConfiguredArchive(ctx, database)
	}
	return doc, err
}

func readConfiguredArchive(ctx context.Context, database string) (object, error) {
	setting := func(key, fallback, def string) string {
		if v := os.Getenv(key); v != "" {
			return v
		}
		if v := os.Getenv(fallback); v != "" {
			return v
		}
		return def
	}
	host := setting("ANALYTICS_DB_HOST", "POSTGRES_HOST", "localhost")
	port := setting("ANALYTICS_DB_PORT", "POSTGRES_PORT", "5432")
	user := setting("ANALYTICS_DB_USER", "POSTGRES_USER", "")
	password := setting("ANALYTICS_DB_PASSWORD", "DB_PASSWORD", "")
	dsn := url.URL{Scheme: "postgres", Host: net.JoinHostPort(host, port), User: url.UserPassword(user, password), Path: "/" + database, RawQuery: "connect_timeout=5&sslmode=disable"}
	db, err := sql.Open("postgres", dsn.String())
	if err != nil {
		return nil, err
	}
	defer db.Close()
	return archiveSnapshot(ctx, db)
}
func summary(doc object) any {
	if doc["summary"] != nil {
		return doc["summary"]
	}
	return object{}
}
func items(doc object, field string) []any {
	if field == "hourlyContribution" {
		doc, _ = doc[field].(map[string]any)
		field = "points"
	}
	list, _ := doc[field].([]any)
	if list == nil {
		return []any{}
	}
	return list
}
func (s server) overview(w http.ResponseWriter, r *http.Request) error {
	doc, err := s.snapshot(r.Context())
	if err != nil {
		return err
	}
	remote, err := federation.Community(r.Context(), s.mux, time.Now())
	if err != nil {
		return err
	}
	return send(w, 200, overviewPage(doc, remote, r.URL.Query()))
}

func mergeSummary(raw any, remote federation.CommunityStats) object {
	base, _ := raw.(object)
	totals := maps.Clone(base)
	if totals == nil {
		totals = object{}
	}
	add := func(key string, delta int64) {
		if delta == 0 {
			return
		}
		if _, ok := totals[key]; ok {
			totals[key] = numeric(totals[key]) + float64(delta)
		}
	}
	add("coveredVideos", remote.CoveredVideos)
	add("mau30", remote.Active30)
	add("dau24h", remote.Active24h)
	add("dau", remote.ActiveToday)
	add("contributorCount", remote.Contributors)
	add("totalSubmissions", remote.TotalSubmissions)
	add("communitySubmissions", remote.CommunitySubmissions)
	return totals
}

func overviewPage(doc object, remote federation.CommunityStats, q url.Values) object {
	totals := mergeSummary(summary(doc), remote)
	days := slices.Clone(items(doc, "activity"))
	slices.Reverse(days)
	if len(remote.Days) > 0 {
		byDate := make(map[string]object, len(days))
		for _, row := range days {
			d, _ := row.(object)
			if date, ok := d["date"].(string); ok {
				byDate[date] = d
			}
		}
		for date, extra := range remote.Days {
			// The local snapshot is shared with other pages and subsequent requests.
			d := maps.Clone(byDate[date])
			if d == nil {
				d = object{"date": date}
			}
			d["dau"] = numeric(d["dau"]) + float64(extra.Contributors)
			d["dailySubmissions"] = numeric(d["dailySubmissions"]) + float64(extra.Submissions)
			d["dailyCoveredVideos"] = numeric(d["dailyCoveredVideos"]) + float64(extra.Videos)
			byDate[date] = d
		}
		days = days[:0]
		for _, d := range byDate {
			days = append(days, d)
		}
		slices.SortFunc(days, func(a, b any) int { return strings.Compare(b.(object)["date"].(string), a.(object)["date"].(string)) })
	}
	n, p, off := bounds(q.Get("page"), len(days), 30)
	if until, err := time.Parse(time.DateOnly, q.Get("until")); err == nil {
		since, err := time.Parse(time.DateOnly, q.Get("since"))
		if err != nil || since.After(until) || until.Sub(since) >= 90*24*time.Hour {
			since = until.AddDate(0, 0, -29)
		}
		start := since.Format(time.DateOnly)
		days = slices.DeleteFunc(days, func(row any) bool {
			d, _ := row.(object)
			date, _ := d["date"].(string)
			return date < start || date > q.Get("until")
		})
	} else {
		size := 30
		if q.Get("days") == "7" {
			size = 7
		}
		days = days[off:min(off+size, len(days))]
	}
	return object{"kind": "overview", "summary": totals, "days": days, "number": n, "pages": p}
}

var pagePattern = regexp.MustCompile(`^[1-9][0-9]{0,8}$`)

func (s server) snapshotAPI(w http.ResponseWriter, r *http.Request) error {
	doc, err := s.snapshot(r.Context())
	if err != nil {
		return err
	}
	if doc == nil {
		return send(w, 503, object{"detail": "Statistics have not been generated yet"})
	}
	tag, _ := doc["sourceUpdatedAt"].(string)
	if tag == "" {
		tag, _ = doc["generatedAt"].(string)
	}
	tag = "stats-" + tag
	q := r.URL.Query()
	body := doc
	if q.Has("collection") || q.Has("page") || q.Has("pageSize") {
		field := q.Get("collection")
		if field == "" {
			field = "activity"
		}
		if !slices.Contains([]string{"activity", "skipSnapshots", "categoryDistribution", "contributorDistribution", "hourlyContribution"}, field) {
			http.Error(w, "Bad Request", 400)
			return nil
		}
		list := items(doc, field)
		page, ok := paginate(q, len(list))
		if !ok {
			http.Error(w, "Bad Request", 400)
			return nil
		}
		start, end := page.span()
		body = object{"collection": field, "items": list[start:end], "pagination": page}
		tag += fmt.Sprintf("-%s-%d-%d", field, page.Page, page.Size)
	}
	etag := strconv.Quote(tag)
	w.Header().Set("ETag", etag)
	w.Header().Set("Cache-Control", "public, max-age=300, stale-while-revalidate=60")
	for _, value := range strings.Split(r.Header.Get("If-None-Match"), ",") {
		v := strings.TrimSpace(value)
		if v == "*" || strings.TrimPrefix(v, "W/") == etag {
			w.WriteHeader(304)
			return nil
		}
	}
	return send(w, 200, body)
}

// Group by display name for the public leaderboard and by account for the account directory.
const contributions = `WITH contributions AS (
 SELECT "userID",count(*) AS submissions,sum(views) AS views,sum(("endTime"-"startTime")/60.0*views) AS minutes
 FROM "sponsorTimes" WHERE votes>-2 AND "shadowHidden"<>1 GROUP BY "userID"
 UNION ALL SELECT DISTINCT "userID",0,0,0 FROM "portVideo" WHERE votes>-2 AND hidden=0)
 SELECT coalesce(u."userName",c."userID") AS name, sum(submissions) AS submissions,sum(minutes) AS minutes,sum(views) AS views`
const contributors = ` FROM contributions c LEFT JOIN "userNames" u USING ("userID") WHERE NOT EXISTS (SELECT 1 FROM "shadowBannedUsers" b WHERE b."userID"=c."userID") `

func (s server) home(w http.ResponseWriter, r *http.Request) error {
	for _, k := range []string{"videoid", "uuid", "username", "userid"} {
		if r.URL.Query().Get(k) != "" {
			http.Redirect(w, r, "/api/site/browser/?"+r.URL.RawQuery, 302)
			return nil
		}
	}
	rows, err := s.ranked(r, "submissions", "")
	if err != nil {
		return err
	}
	doc, err := s.snapshot(r.Context())
	if err != nil {
		return err
	}
	remote, err := federation.Community(r.Context(), s.mux, time.Now())
	if err != nil {
		return err
	}
	return send(w, 200, object{"kind": "home", "summary": mergeSummary(summary(doc), remote), "leaders": leaders(rows[:min(5, len(rows))], false)})
}
func leaders(rows []object, accounts bool) [][]any {
	leaders := make([][]any, 0, len(rows))
	for _, row := range rows {
		item := []any{row["name"], numeric(row["submissions"]), numeric(row["minutes"]), numeric(row["views"])}
		if accounts {
			if item[0] == "" {
				item[0] = row["userid"]
			}
			item = append(item, row["userid"])
		}
		leaders = append(leaders, item)
	}
	return leaders
}
func (s server) stats(w http.ResponseWriter, r *http.Request) error {
	accounts := r.URL.Query().Get("accounts") == "1"
	var rows []object
	var err error
	size := 25
	if accounts {
		size = 500
		rows, err = cached(s, "accounts", time.Hour, func() ([]object, error) {
			return s.rows(r.Context(), contributions+`,c."userID" AS userid`+contributors+` GROUP BY c."userID",u."userName" ORDER BY submissions DESC,c."userID"`)
		})
	} else {
		rows, err = s.ranked(r, "submissions", "")
	}
	if err != nil {
		return err
	}
	n, p, off := bounds(r.URL.Query().Get("page"), len(rows), size)
	body := object{"kind": "ranking", "leaders": leaders(rows[off:min(off+size, len(rows))], accounts), "number": n, "pages": p}
	if !accounts {
		start := 0
		if len(rows) > 0 {
			start = off + 1
		}
		body["start"] = start
	}
	return send(w, 200, body)
}
