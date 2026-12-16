package users

import (
	"bsb/goapi/internal/federation"
	"bsb/goapi/internal/identity"
	"context"
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"strings"
	"unicode/utf16"

	"bsb/goapi/internal/storage"
)

type api struct {
	mux        *http.ServeMux
	db         *sql.DB
	postgres   bool
	reward     float64
	categories map[string]bool
}

func Register(mux *http.ServeMux, db *sql.DB, postgres bool, config map[string]any) {
	a := api{mux: mux, db: db, postgres: postgres, reward: 86400, categories: categoryRegistry(config)}
	switch n := config["maxRewardTimePerSegmentInSeconds"].(type) {
	case float64:
		a.reward = n
	case int:
		a.reward = float64(n)
	}
	mux.HandleFunc("GET /api/userID", a.search)
	mux.HandleFunc("GET /api/userInfo", a.info)
	mux.HandleFunc("GET /api/userStats", a.stats)
	registerDashboards(mux, a, config)
	for _, path := range []string{"getUsername", "getViewsForUser", "getSavedTimeForUser", "isUserVIP"} {
		mux.HandleFunc("GET /api/"+path, a.privateLookup)
	}
}

func categoryRegistry(config map[string]any) map[string]bool {
	result := map[string]bool{}
	definitions, _ := config["categories"].(map[string]any)
	for name, value := range definitions {
		fields, _ := value.(map[string]any)
		result[name], _ = fields["enabled"].(bool)
	}
	return result
}

func hashID(value string) string {
	return identity.Hash(value, 5000)
}

func publicID(r *http.Request) (string, bool) {
	q := r.URL.Query()
	if id := q.Get("userID"); id != "" {
		return hashID(id), true
	}
	return q.Get("publicUserID"), q.Has("publicUserID")
}

func (a api) bind(query string) string {
	if !a.postgres {
		return query
	}
	index := 0
	parts := strings.Split(query, "?")
	var b strings.Builder
	for _, part := range parts {
		if index > 0 {
			b.WriteByte('$')
			b.WriteString(strconv.Itoa(index))
		}
		b.WriteString(part)
		index++
	}
	return b.String()
}

func reply(w http.ResponseWriter, v any) {
	writeJSON(w, http.StatusOK, v)
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	data, err := json.Marshal(v)
	if err != nil {
		status(w, 500)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_, _ = w.Write(data)
}
func text(w http.ResponseWriter, code int, contentType, body string) {
	w.Header().Set("Content-Type", contentType+"; charset=utf-8")
	w.WriteHeader(code)
	_, _ = io.WriteString(w, body)
}

func status(w http.ResponseWriter, code int) { text(w, code, "text/plain", http.StatusText(code)) }

func invalid(w http.ResponseWriter, message string) {
	text(w, http.StatusBadRequest, "text/html", message)
}

func (a api) row(ctx context.Context, query string, args ...any) *sql.Row {
	return a.db.QueryRowContext(ctx, a.bind(query), args...)
}

func replicaValue[T any](ctx context.Context, a api, query string, args ...any) (T, error) {
	return storage.ReadPublic(ctx, a.db, func(ctx context.Context, db storage.ReadQueries) (T, error) {
		var value T
		err := db.QueryRowContext(ctx, a.bind(query), args...).Scan(&value)
		return value, err
	})
}

const nameQuery = `SELECT "userName" FROM "userNames" WHERE "userID"=?`

func (a api) name(ctx context.Context, id string) (string, error) {
	var name sql.NullString
	err := a.row(ctx, nameQuery, id).Scan(&name)
	if err != nil && err != sql.ErrNoRows {
		return id, err
	}
	if name.Valid && name.String != "" {
		return name.String, nil
	}
	if canon, _ := federation.EquivalentUsers(ctx, a.mux, id); canon != "" && canon != id {
		if cErr := a.row(ctx, nameQuery, canon).Scan(&name); cErr == nil && name.Valid && name.String != "" {
			return name.String, nil
		}
	}
	if remote, fErr := federation.Username(ctx, a.mux, id); fErr == nil && remote != "" {
		return remote, nil
	}
	return id, nil
}

const vipQuery = `SELECT EXISTS(SELECT 1 FROM "vipUsers" WHERE "userID"=?)`
const bannedQuery = `SELECT EXISTS(SELECT 1 FROM "shadowBannedUsers" WHERE "userID"=?)`
const minutes = `((CASE WHEN "endTime"-"startTime">? THEN ? ELSE "endTime"-"startTime" END)/60.0)*"views"`

func (a api) privateLookup(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	if !q.Has("userID") {
		status(w, 400)
		return
	}
	id := hashID(q.Get("userID"))
	ctx := r.Context()
	out := map[string]any{}
	var err error
	switch r.URL.Path {
	case "/api/getUsername":
		var name sql.NullString
		name, err = replicaValue[sql.NullString](ctx, a, nameQuery, id)
		if err == sql.ErrNoRows {
			err = nil
		}
		out["userName"] = id
		if name.Valid && name.String != "" {
			out["userName"] = name.String
		} else if remote, fErr := federation.Username(ctx, a.mux, id); fErr == nil && remote != "" {
			out["userName"] = remote
		}
	case "/api/isUserVIP":
		var vip bool
		err = a.row(ctx, vipQuery, id).Scan(&vip)
		out["hashedUserID"] = id
		out["vip"] = vip
	case "/api/getViewsForUser":
		var count sql.NullInt64
		count, err = replicaValue[sql.NullInt64](ctx, a, `SELECT SUM(CASE WHEN "shadowHidden"=1 THEN 0 ELSE "views" END) FROM "sponsorTimes" WHERE "userID"=?`, id)
		if err == nil && !count.Valid {
			status(w, 404)
			return
		}
		out["viewCount"] = count.Int64
	case "/api/getSavedTimeForUser":
		var saved sql.NullFloat64
		saved, err = replicaValue[sql.NullFloat64](ctx, a, `SELECT SUM(`+minutes+`) FROM "sponsorTimes" WHERE "userID"=? AND "votes">-1 AND "shadowHidden"!=1`, a.reward, a.reward, id)
		if err == nil && !saved.Valid {
			status(w, 404)
			return
		}
		out["timeSaved"] = saved.Float64
	}
	if err != nil {
		status(w, 500)
		return
	}
	reply(w, out)
}

func (a api) search(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	name := q.Get("username")
	length := len(utf16.Encode([]rune(name)))
	exact := q.Get("exact") == "true"
	if !q.Has("username") || length > 64 || !exact && length < 3 {
		status(w, 400)
		return
	}
	rawName := name
	predicate := `= ?`
	if !exact {
		predicate = `LIKE ? ESCAPE '\'`
		name = "%" + strings.NewReplacer(`\`, `\\`, `_`, `\_`, `%`, `\%`).Replace(name) + "%"
	}
	rows, err := a.db.QueryContext(r.Context(), a.bind(`SELECT "userName","userID" FROM "userNames" WHERE "userName" `+predicate+` LIMIT 10`), name)
	if err != nil {
		status(w, 500)
		return
	}
	defer rows.Close()
	type match struct {
		Name string `json:"userName"`
		ID   string `json:"userID"`
	}
	var matches []match
	seen := map[string]bool{}
	for rows.Next() {
		var m match
		if rows.Scan(&m.Name, &m.ID) != nil {
			status(w, 500)
			return
		}
		seen[m.ID] = true
		matches = append(matches, m)
	}
	if rows.Err() != nil {
		status(w, 500)
		return
	}
	if len(matches) < 10 {
		if remote, fErr := federation.SearchUsers(r.Context(), a.mux, rawName, exact, 10-len(matches)); fErr == nil {
			for _, m := range remote {
				if !seen[m.UserID] {
					seen[m.UserID] = true
					matches = append(matches, match{Name: m.UserName, ID: m.UserID})
					if len(matches) >= 10 {
						break
					}
				}
			}
		}
	}
	if len(matches) == 0 {
		status(w, 404)
		return
	}
	reply(w, matches)
}
