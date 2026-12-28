package site

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"bsb/goapi/internal/browser"
)

type object = map[string]any
type server struct {
	mux   *http.ServeMux
	db    *sql.DB
	cache *sync.Map
	file  *snapshotFile
}
type handler func(http.ResponseWriter, *http.Request) error

func Register(mux *http.ServeMux, db *sql.DB, postgres bool, config map[string]any) {
	registerActivity(mux, db, postgres)
	if os.Getenv("POSTGRES_DB") == "" || os.Getenv("POSTGRES_USER") == "" || os.Getenv("STATS_DATA_FILE") == "" {
		return
	}
	RegisterDirect(mux, db)
}

// RegisterDirect installs the read-only site reporting routes against db without
// requiring primary analytics environment variables (used by standalone bridge nodes).
func RegisterDirect(mux *http.ServeMux, db *sql.DB) {
	s := server{mux: mux, db: db, cache: &sync.Map{}, file: &snapshotFile{}}
	route := func(path string, h handler) {
		wrap := func(w http.ResponseWriter, r *http.Request) {
			if err := h(w, r); err != nil {
				log.Printf("site: %v", err)
				http.Error(w, "Internal Server Error", 500)
			}
		}
		mux.HandleFunc("GET "+path, wrap)
		mux.HandleFunc("GET "+path+"/{$}", wrap)
	}
	for _, k := range []string{"browser", "video", "uuid", "userid"} {
		path := "/api/site/" + k
		if k != "browser" {
			path += "/{id}"
		}
		route(path, func(w http.ResponseWriter, r *http.Request) error { return s.segments(w, r, k) })
	}
	for path, kind := range map[string]string{"install": "install", "donate": "support", "admin": "federationAdmin", "federation/admin": "federationAdmin", "federation": "federation"} {
		route("/api/site/"+path, func(w http.ResponseWriter, r *http.Request) error { return send(w, 200, object{"kind": kind}) })
	}
	route("/api/site/pubkey/{key}", func(w http.ResponseWriter, r *http.Request) error {
		key := r.PathValue("key")
		if !publicID.MatchString(key) {
			return missing(w)
		}
		return send(w, 200, object{"kind": "pubkey", "publicKey": key})
	})
	mux.HandleFunc("GET /api/site/username/{name...}", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/api/site/browser/?"+url.Values{"username": {strings.TrimSuffix(r.PathValue("name"), "/")}}.Encode(), 302)
	})
	route("/api/site/stats/overview", s.overview)
	route("/stats/api/overview", s.snapshotAPI)
	for _, path := range []string{"/api/getDaysSavedFormatted", "/stats/api/days-saved"} {
		route(path, s.daysSaved)
	}
	route("/api/site", s.home)
	route("/api/site/stats", s.stats)
	for _, path := range []string{"/api/getTotalStats", "/stats/api/total"} {
		route(path, s.total)
	}
	for _, path := range []string{"/api/getTopUsers", "/api/getTopCategoryUsers", "/stats/api/top-users", "/stats/api/top-category-users"} {
		route(path, s.leaderboard)
	}
	mux.HandleFunc("GET /api/site/", func(w http.ResponseWriter, r *http.Request) { missing(w) })
}

func send(w http.ResponseWriter, status int, data any) error {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	return json.NewEncoder(w).Encode(data)
}
func missing(w http.ResponseWriter) error { return send(w, 404, object{"kind": "missing"}) }

func (s server) rows(ctx context.Context, q string, args ...any) ([]object, error) {
	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	names, err := rows.Columns()
	if err != nil {
		return nil, err
	}
	list := []object{}
	for rows.Next() {
		vals := make([]any, len(names))
		ptrs := make([]any, len(names))
		for i := range vals {
			ptrs[i] = &vals[i]
		}
		if err := rows.Scan(ptrs...); err != nil {
			return nil, err
		}
		row := object{}
		for i, name := range names {
			v := vals[i]
			if b, ok := v.([]byte); ok {
				v = string(b)
			}
			row[name] = v
		}
		list = append(list, row)
	}
	return list, rows.Err()
}

func bounds(raw string, total, size int) (number, pages, offset int) {
	return browser.Bounds(raw, total, size)
}

var publicID = regexp.MustCompile(`^[a-f0-9]{64}$`)
var videoID = regexp.MustCompile(`^(?:https?://(?:www\.|m\.)?bilibili\.com/video/)?(BV[0-9A-Za-z]{10}|av\d+)/?(?:[?#].*)?$`)
var labels = browser.Labels

func label(v any) any {
	if name := labels[fmt.Sprint(v)]; name != "" {
		return name
	}
	return v
}
func numeric(v any) float64 { f, _ := strconv.ParseFloat(fmt.Sprint(v), 64); return f }

var beijing = time.FixedZone("UTC+8", 8*3600)

func timestamp(t time.Time) string { return t.In(beijing).Format("2006-01-02 15:04:05") }
