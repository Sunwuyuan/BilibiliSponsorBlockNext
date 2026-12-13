package mutations

import (
	"context"
	"crypto/subtle"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"math"
	"mime"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"bsb/goapi/internal/cache"
	"bsb/goapi/internal/identity"
)

type handlers struct {
	db          *sql.DB
	admin       string
	expiryHours float64
	config      map[string]any
	postgres    bool
	moderation  *moderator
	edge        *edgePurger
	lookup      *channelLookup
}

func Register(mux *http.ServeMux, db, privateDB *sql.DB, postgres bool, config map[string]any) {
	admin, _ := config["adminUserID"].(string)
	hours := float64(16300000)
	switch configured := config["hoursAfterWarningExpires"].(type) {
	case float64:
		hours = configured
	case int:
		hours = float64(configured)
	}
	h := handlers{db: db, admin: admin, expiryHours: hours, config: config, postgres: postgres, moderation: newModerator(config), edge: newEdgePurger(config), lookup: &channelLookup{gate: make(chan struct{}, 1)}}
	missingStore := cache.FromContext(context.Background())
	redisConfig, _ := config["redis"].(map[string]any)
	bind := func(path string, handler func(http.ResponseWriter, *http.Request, map[string]any)) {
		mux.HandleFunc("POST "+path, func(w http.ResponseWriter, r *http.Request) {
			if config["mode"] == "mirror" || config["mode"] == "community-mirror" {
				w.Header().Set("Allow", "GET, HEAD, OPTIONS")
				reply(w, 405, map[string]string{"error": "read_only_mirror", "message": "This node does not accept writes"})
				return
			}
			if config["readOnly"] == true {
				status(w, 500)
				return
			}
			var body map[string]any
			media, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
			if media == "application/json" {
				data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 100<<10))
				var limit *http.MaxBytesError
				if errors.As(err, &limit) {
					status(w, 413)
					return
				}
				if err != nil || (len(data) > 0 && json.Unmarshal(data, &body) != nil) {
					status(w, 400)
					return
				}
			}
			if redisConfig["enabled"] == true && cache.FromContext(r.Context()) == missingStore {
				store, err := cache.New(config)
				if err != nil {
					status(w, 500)
					return
				}
				defer store.Close()
				store.Wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { handler(w, r, body) })).ServeHTTP(w, r)
				return
			}
			handler(w, r, body)
		})
	}
	bind("/api/addUserAsVIP", h.vip)
	bind("/api/warnUser", h.warn)
	bind("/api/feature", h.feature)
	bind("/api/setUsername", h.username)
	bind("/api/clearCache", h.clearCache)
	bind("/api/purgeAllSegments", h.purge)
	bind("/api/segmentShift", h.shift)
	bind("/api/shadowBanUser", h.shadowBan)
	bind("/api/addUserAsTempVIP", h.tempVIP)
	mux.HandleFunc("GET /api/featureFlag/{name}", func(w http.ResponseWriter, r *http.Request) {
		if r.PathValue("name") != "deArrowPaywall" {
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.WriteHeader(404)
			return
		}
		out := map[string]any{}
		if enabled, ok := config["deArrowPaywall"]; ok {
			out["enabled"] = enabled
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_ = json.NewEncoder(w).Encode(out)
	})
}

func reply(w http.ResponseWriter, code int, value map[string]string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(value)
}

func status(w http.ResponseWriter, code int) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(code)
	_, _ = io.WriteString(w, http.StatusText(code))
}

func publicID(id string) string {
	return identity.Hash(id, 5000)
}

func (h handlers) vip(w http.ResponseWriter, r *http.Request, _ map[string]any) {
	q, err := url.ParseQuery(r.URL.RawQuery)
	target, admin := q.Get("userID"), q.Get("adminUserID")
	if err != nil || target == "" || admin == "" || len(q["userID"]) != 1 || len(q["adminUserID"]) != 1 || len(q["enabled"]) > 1 {
		status(w, 400)
		return
	}
	if subtle.ConstantTimeCompare([]byte(publicID(admin)), []byte(h.admin)) != 1 {
		status(w, 403)
		return
	}
	if h.db == nil {
		status(w, 500)
		return
	}
	query := `DELETE FROM "vipUsers" WHERE "userID"=$1`
	if q.Get("enabled") == "true" {
		query = `INSERT INTO "vipUsers" ("userID") SELECT $1 WHERE NOT EXISTS (SELECT 1 FROM "vipUsers" WHERE "userID"=$1) ON CONFLICT DO NOTHING`
	}
	if _, err = h.db.ExecContext(r.Context(), query, target); err != nil {
		status(w, 500)
		return
	}
	status(w, 200)
}

func (h handlers) warn(w http.ResponseWriter, r *http.Request, body map[string]any) {
	target, _ := body["userID"].(string)
	issuer, _ := body["issuerUserID"].(string)
	reason, _ := body["reason"].(string)
	enabled := true
	if body["enabled"] != nil {
		var ok bool
		enabled, ok = body["enabled"].(bool)
		if !ok {
			status(w, 400)
			return
		}
	}
	if target == "" {
		reply(w, 400, map[string]string{"message": "Missing parameters"})
		return
	}
	kind := any(0)
	if v := body["type"]; v != nil {
		switch n := v.(type) {
		case float64:
			if n != math.Trunc(n) {
				status(w, 400)
				return
			}
			kind = n
		case string:
			i, err := strconv.Atoi(strings.TrimSpace(n))
			if err != nil {
				status(w, 400)
				return
			}
			kind = i
		default:
			status(w, 400)
			return
		}
	}
	if issuer == "" && enabled {
		reply(w, 403, map[string]string{"message": "Not a VIP"})
		return
	}
	if issuer == "" {
		target = publicID(target)
	} else {
		issuer = publicID(issuer)
	}
	if h.db == nil {
		status(w, 500)
		return
	}
	ctx := r.Context()
	tx, err := h.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelSerializable})
	if err != nil {
		status(w, 500)
		return
	}
	defer tx.Rollback()
	if issuer != "" {
		var vip bool
		if err = tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM "vipUsers" WHERE "userID"=$1)`, issuer).Scan(&vip); err != nil {
			status(w, 500)
			return
		}
		if !vip {
			reply(w, 403, map[string]string{"message": "Not a VIP"})
			return
		}
	}
	action := "removed from"
	if !enabled {
		_, err = tx.ExecContext(ctx, `UPDATE "warnings" SET "enabled"=0 WHERE "userID"=$1 AND "type"=$2`, target, kind)
	} else {
		now := time.Now().UnixMilli()
		var issued int64
		var active int
		err = tx.QueryRowContext(ctx, `SELECT "issueTime", "enabled" FROM "warnings" WHERE "userID"=$1 AND "issuerUserID"=$2 AND "type"=$3`, target, issuer, kind).Scan(&issued, &active)
		switch {
		case errors.Is(err, sql.ErrNoRows):
			if reason == "" {
				reply(w, 400, map[string]string{"message": "Missing warning reason"})
				return
			}
			action = "issued to"
			_, err = tx.ExecContext(ctx, `INSERT INTO "warnings" ("userID","issueTime","issuerUserID","enabled","reason","type") VALUES ($1,$2,$3,1,$4,$5)`, target, now, issuer, reason, kind)
		case err != nil:
			status(w, 500)
			return
		case active != 0 || float64(issued) <= math.Floor(float64(now)-h.expiryHours*3600000):
			status(w, 409)
			return
		default:
			action = "re-enabled for"
			_, err = tx.ExecContext(ctx, `UPDATE "warnings" SET "enabled"=1,"reason"=$1 WHERE "userID"=$2 AND "issueTime"=$3`, reason, target, issued)
		}
	}
	if err != nil || tx.Commit() != nil {
		status(w, 500)
		return
	}
	reply(w, 200, map[string]string{"message": "Tip " + action + " user '" + target + "'."})
}
