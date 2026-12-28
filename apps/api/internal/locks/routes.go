package locks

import (
	"cmp"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf16"
)

type api struct {
	db         *sql.DB
	postgres   bool
	categories map[string]struct {
		Enabled bool
		Actions []string
	}
	maxPrefix int
}

func Register(mux *http.ServeMux, db, privateDB *sql.DB, postgres bool, config map[string]any) {
	a := api{db: db, postgres: postgres, maxPrefix: 32}
	// The configuration loader resolves built-in categories and user overrides together.
	raw, _ := json.Marshal(config["categories"])
	_ = json.Unmarshal(raw, &a.categories)
	if n, err := strconv.Atoi(fmt.Sprint(config["maximumPrefix"])); err == nil && n != 0 {
		a.maxPrefix = n
	}
	mux.HandleFunc("GET /api/lockCategories", a.get)
	mux.HandleFunc("GET /api/lockCategories/{prefix}", a.byHash)
	mux.HandleFunc("GET /api/lockReason", a.reasons)
	mux.HandleFunc("POST /api/lockCategories", a.mutate)
	mux.HandleFunc("DELETE /api/lockCategories", a.mutate)
}

var defaultActions = []string{"skip", "mute"}
var token = regexp.MustCompile(`^[a-z_|-]*$`)
var hexPrefix = regexp.MustCompile(`^[a-fA-F0-9]+$`)

func queryList(q url.Values, single, plural string, fallback []string) ([]string, bool) {
	values := append(slices.Clone(q[single]), q[single+"[]"]...)
	if raw := q.Get(plural); raw != "" || len(q[plural]) > 1 {
		var items []any
		if len(q[plural]) != 1 || json.Unmarshal([]byte(raw), &items) != nil || items == nil {
			return nil, false
		}
		values = []string{}
		for _, item := range items {
			if s, ok := item.(string); ok {
				values = append(values, s)
			}
		}
	} else if len(values) == 0 || len(values) == 1 && values[0] == "" && !q.Has(single+"[]") {
		values = fallback
	}
	return slices.DeleteFunc(slices.Clone(values), func(s string) bool { return !token.MatchString(s) }), true
}

func jsonReply(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}
func text(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(status)
	_, _ = fmt.Fprint(w, message)
}
func failure(w http.ResponseWriter, status int) { text(w, status, http.StatusText(status)) }

func pageNumber(q url.Values, key string, fallback, max int) (int, bool) {
	values, ok := q[key]
	if !ok {
		return fallback, true
	}
	if len(values) != 1 || values[0] == "" || values[0][0] < '1' || values[0][0] > '9' {
		return 0, false
	}
	n, err := strconv.Atoi(values[0])
	return n, err == nil && n <= max
}
func list[T any](w http.ResponseWriter, r *http.Request, items []T) {
	q := r.URL.Query()
	if !q.Has("page") && !q.Has("pageSize") {
		jsonReply(w, 200, items)
		return
	}
	page, ok := pageNumber(q, "page", 1, 999999999)
	size, valid := pageNumber(q, "pageSize", 25, 100)
	if !ok || !valid {
		text(w, 400, "Invalid pagination parameters.")
		return
	}
	start := int(min(int64(page-1)*int64(size), int64(len(items))))
	jsonReply(w, 200, map[string]any{"items": items[start:min(start+size, len(items))], "pagination": map[string]int{"page": page, "pageSize": size, "total": len(items), "pages": (len(items) + size - 1) / size}})
}

type group struct {
	Video      string   `json:"videoID"`
	Hash       string   `json:"hash"`
	Reason     string   `json:"reason"`
	Categories []string `json:"categories"`
}

// JavaScript compares reason lengths in UTF-16 code units.
func reasonLength(reason string) int {
	n := 0
	for _, r := range reason {
		n += utf16.RuneLen(r)
	}
	return n
}

func (a api) get(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	video := q.Get("videoID")
	actions, ok := queryList(q, "actionType", "actionTypes", defaultActions)
	if video == "" || !ok {
		failure(w, 400)
		return
	}
	rows, err := a.db.QueryContext(r.Context(), `SELECT category,reason,"actionType" FROM "lockCategories" WHERE "videoID"=$1 AND service='YouTube'`, video)
	if err != nil {
		failure(w, 500)
		return
	}
	defer rows.Close()
	categories := []string{}
	longest := ""
	for rows.Next() {
		var cat, reason, action string
		if rows.Scan(&cat, &reason, &action) != nil {
			failure(w, 500)
			return
		}
		if slices.Contains(actions, action) {
			categories = append(categories, cat)
			if reasonLength(reason) >= reasonLength(longest) {
				longest = reason
			}
		}
	}
	if rows.Err() != nil {
		failure(w, 500)
		return
	}
	if len(categories) == 0 || categories[0] == "" {
		failure(w, 404)
		return
	}
	jsonReply(w, 200, map[string]any{"reason": longest, "categories": categories, "actionTypes": actions})
}

func (a api) byHash(w http.ResponseWriter, r *http.Request) {
	prefix := r.PathValue("prefix")
	actions, ok := queryList(r.URL.Query(), "actionType", "actionTypes", defaultActions)
	if !ok {
		failure(w, 400)
		return
	}
	if len(prefix) < 4 || len(prefix) > a.maxPrefix || !hexPrefix.MatchString(prefix) {
		text(w, 400, "Hash prefix does not match format requirements.")
		return
	}
	rows, err := a.db.QueryContext(r.Context(), `SELECT "videoID","hashedVideoID",category,reason,"actionType" FROM "lockCategories" WHERE "hashedVideoID" LIKE $1`, strings.ToLower(prefix)+"%")
	if err != nil {
		failure(w, 500)
		return
	}
	defer rows.Close()
	groups := []group{}
	indexes := map[string]int{}
	for rows.Next() {
		var video, hash, cat, reason, action string
		if rows.Scan(&video, &hash, &cat, &reason, &action) != nil {
			failure(w, 500)
			return
		}
		if !slices.Contains(actions, action) {
			continue
		}
		i, exists := indexes[video]
		if !exists {
			i = len(groups)
			indexes[video] = i
			groups = append(groups, group{Video: video, Hash: hash, Reason: reason})
		}
		g := &groups[i]
		g.Categories = append(g.Categories, cat)
		if reasonLength(reason) > reasonLength(g.Reason) {
			g.Reason = reason
		}
	}
	if rows.Err() != nil {
		failure(w, 500)
		return
	}
	// Object.values enumerates array-index keys first, even when inserted later.
	slices.SortStableFunc(groups, func(left, right group) int {
		return cmp.Compare(objectIndex(left.Video), objectIndex(right.Video))
	})
	list(w, r, groups)
}

func objectIndex(video string) uint64 {
	const last = 1<<32 - 1
	n, err := strconv.ParseUint(video, 10, 32)
	if err != nil || strconv.FormatUint(n, 10) != video {
		return last
	}
	return n
}

type reasonEntry struct {
	Category string `json:"category"`
	Locked   int    `json:"locked"`
	Reason   string `json:"reason"`
	User     string `json:"userID"`
	Name     string `json:"userName"`
}

func (a api) reasons(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	video := q.Get("videoID")
	actions, ok := queryList(q, "actionType", "actionTypes", defaultActions)
	cats, valid := queryList(q, "category", "categories", nil)
	var errors []string
	if video == "" {
		errors = append(errors, "No videoID provided")
	}
	if !ok {
		errors = append(errors, "actionTypes parameter does not match format requirements")
	}
	if !valid {
		errors = append(errors, "Categories parameter does not match format requirements.")
	}
	if len(errors) > 0 {
		text(w, 400, strings.Join(errors, ", "))
		return
	}
	rows, err := a.db.QueryContext(r.Context(), `SELECT l.category,l.reason,l."actionType",COALESCE(l."userID",''),COALESCE(u."userName",'') FROM "lockCategories" l LEFT JOIN "userNames" u ON u."userID"=l."userID" WHERE l."videoID"=$1`, video)
	if err != nil {
		failure(w, 500)
		return
	}
	defer rows.Close()
	byCategory := map[string]reasonEntry{}
	for rows.Next() {
		var entry reasonEntry
		var action string
		if rows.Scan(&entry.Category, &entry.Reason, &action, &entry.User, &entry.Name) != nil {
			failure(w, 500)
			return
		}
		if _, seen := byCategory[entry.Category]; !seen && slices.Contains(actions, action) {
			if entry.User != "" {
				entry.Locked = 1
			} else {
				entry = reasonEntry{Category: entry.Category}
			}
			byCategory[entry.Category] = entry
		}
	}
	if rows.Err() != nil {
		failure(w, 500)
		return
	}
	result := []reasonEntry{}
	for _, cat := range cats {
		def := a.categories[cat]
		if def.Enabled && slices.ContainsFunc(actions, func(s string) bool { return slices.Contains(def.Actions, s) }) {
			entry, ok := byCategory[cat]
			if !ok {
				entry.Category = cat
			}
			result = append(result, entry)
		}
	}
	list(w, r, result)
}
