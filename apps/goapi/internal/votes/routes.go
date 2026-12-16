package votes

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"log"
	"math"
	"mime"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"bsb/goapi/internal/identity"
)

type object = map[string]any
type service struct {
	mux     *http.ServeMux
	db      *sql.DB
	pg      bool
	private string
	cfg     object
	purge   *purger
}
type result struct {
	code int
	body string
}

var ok = result{200, ""}
var integer = regexp.MustCompile(`^-?\d+$`)

func text(v any) string { s, _ := v.(string); return s }
func number(c object, k string, d float64) float64 {
	switch n := c[k].(type) {
	case float64:
		return n
	case int:
		return float64(n)
	}
	return d
}
func Register(mux *http.ServeMux, db, privateDB *sql.DB, postgres bool, config map[string]any) {
	h := &service{mux: mux, db: db, pg: postgres, private: "privateDB.", cfg: config, purge: newPurger(config)}
	if postgres {
		h.private = "private."
	}
	for _, method := range []string{"GET", "POST"} {
		mux.HandleFunc(method+" /api/voteOnSponsorTime", h.route(true))
		mux.HandleFunc(method+" /api/viewedVideoSponsorTime", h.route(false))
	}
}
func fields(w http.ResponseWriter, r *http.Request, vote bool) (object, int) {
	data := object{}
	media, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if media == "application/json" {
		raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 100<<10))
		var large *http.MaxBytesError
		if errors.As(err, &large) {
			return nil, 413
		}
		if err != nil || len(raw) > 0 && json.Unmarshal(raw, &data) != nil {
			return nil, 400
		}
		if data == nil {
			data = object{}
		}
	}
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return nil, 400
	}
	for k, vs := range q {
		if len(vs) != 1 {
			if vote || k == "UUID" {
				return nil, 400
			}
			continue
		}
		if vote && (k == "userID" || k == "UUID") && vs[0] == "" {
			continue
		}
		data[k] = vs[0]
	}
	if vote {
		for k := range data {
			switch k {
			case "UUID", "userID", "category", "type":
			default:
				return nil, 400
			}
		}
	}
	return data, 0
}
func (h *service) route(vote bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodHead {
			w.Header().Set("Allow", "GET, POST")
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if h.cfg["mode"] == "mirror" || h.cfg["mode"] == "community-mirror" {
			w.Header().Set("Allow", "GET, HEAD, OPTIONS")
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(405)
			io.WriteString(w, `{"error":"read_only_mirror","message":"This node does not accept writes"}`)
			return
		}
		if h.cfg["readOnly"] == true {
			http.Error(w, "Internal Server Error", 500)
			return
		}
		data, code := fields(w, r, vote)
		if code != 0 {
			http.Error(w, http.StatusText(code), code)
			return
		}
		id := text(data["UUID"])
		out := result{400, ""}
		var err error
		if vote {
			out, err = h.vote(r, data, id)
		} else if id != "" {
			out, err = h.view(r.Context(), id)
		} else {
			out.body = "Bad Request"
		}
		if err != nil {
			log.Printf("segment mutation failed: %v", err)
			if vote {
				w.Header().Set("Content-Type", "application/json")
				out = result{500, `{"error":"Internal error creating segment vote"}`}
			} else {
				out = result{500, "Internal Server Error"}
			}
		}
		w.WriteHeader(out.code)
		io.WriteString(w, out.body)
	}
}
func (h *service) view(ctx context.Context, id string) (result, error) {
	if h.db == nil {
		return result{}, errors.New("database unavailable")
	}
	now := time.Now()
	tx, err := h.db.BeginTx(ctx, nil)
	if err != nil {
		return result{}, err
	}
	defer tx.Rollback()
	var user, service, cat, action string
	var start, end float64
	err = tx.QueryRowContext(ctx, `UPDATE "sponsorTimes" SET views=views+1 WHERE "UUID"=$1 AND "shadowHidden"!=1 RETURNING "userID",service,category,"actionType","startTime","endTime"`, id).Scan(&user, &service, &cat, &action, &start, &end)
	if errors.Is(err, sql.ErrNoRows) {
		return result{200, "OK"}, nil
	}
	if err != nil {
		return result{}, err
	}
	if action == "skip" {
		duration := end - start
		limit := number(h.cfg, "maxRewardTimePerSegmentInSeconds", 600)
		saved := 0.0
		if !math.IsInf(duration, 0) && !math.IsNaN(duration) && !math.IsInf(limit, 0) && !math.IsNaN(limit) {
			saved = math.Round(math.Max(0, math.Min(duration, limit)) * 1000)
		}
		day := now.In(time.FixedZone("CST", 8*3600)).Format("2006-01-02")
		_, err = tx.ExecContext(ctx, `INSERT INTO `+h.private+`segment_daily_stats (stat_date,service,segment_uuid,contributor_public_id,category,action_type,skip_count,saved_ms,updated_at) VALUES ($1,$2,$3,$4,$5,$6,1,$7,$8) ON CONFLICT(stat_date,service,segment_uuid,category,action_type) DO UPDATE SET skip_count=segment_daily_stats.skip_count+1,saved_ms=segment_daily_stats.saved_ms+excluded.saved_ms,updated_at=CASE WHEN excluded.updated_at>segment_daily_stats.updated_at THEN excluded.updated_at ELSE segment_daily_stats.updated_at END`, day, service, id, user, cat, action, int64(saved), now.UnixMilli())
		if err != nil {
			return result{}, err
		}
	}
	return result{200, "OK"}, tx.Commit()
}

type ballot struct {
	id, actor, anonymous, ip, category string
	kind                               int
	vip, temp, own                     bool
}

func (h *service) vote(r *http.Request, data object, id string) (result, error) {
	secret := text(data["userID"])
	verified := identity.FederationUser(r.Context())
	if r.Header.Get("X-BSB-Auth") != "" && verified == "" {
		return result{401, "invalid or replayed authentication"}, nil
	}
	if verified != "" {
		if _, has := data["userID"]; has || r.Method != "POST" {
			return result{401, "ambiguous principal"}, nil
		}
		secret = verified
	}
	raw, typed := data["type"]
	cat, category := data["category"]
	b := ballot{id: id, category: text(cat)}
	if typed && category {
		return result{400, "Bad Request"}, nil
	}
	if typed == category || id == "" || secret == "" || category && b.category == "" {
		return result{400, ""}, nil
	}
	if typed {
		switch v := raw.(type) {
		case string:
			if !integer.MatchString(v) {
				return result{400, "Bad Request"}, nil
			}
			n, e := strconv.Atoi(v)
			if e != nil {
				return result{400, ""}, nil
			}
			b.kind = n
		case float64:
			if v != math.Trunc(v) {
				return result{400, "Bad Request"}, nil
			}
			b.kind = int(v)
		default:
			return result{400, "Bad Request"}, nil
		}
	}
	if float64(len(utf16.Encode([]rune(secret)))) < number(h.cfg, "minUserIDLength", 30) {
		return ok, nil
	}
	if h.db == nil {
		return result{}, errors.New("database unavailable")
	}
	if verified != "" {
		b.actor = verified
		b.anonymous = identity.Hash("bsb-signed-vote:"+verified+":"+id, 5000)
	} else {
		b.actor = identity.Hash(secret, 5000)
		b.anonymous = identity.Hash(secret+id, 5000)
	}
	ip := strings.TrimSpace(strings.SplitN(r.Header.Get("X-Forwarded-For"), ",", 2)[0])
	if ip == "" {
		ip, _, _ = net.SplitHostPort(r.RemoteAddr)
		if ip == "" {
			ip = r.RemoteAddr
			if ip == "" {
				ip = "0.0.0.0"
			}
		}
	}
	if h.cfg["mode"] == "test" {
		ip = "127.0.0.1"
	}
	salt := text(h.cfg["globalSalt"])
	if h.cfg["globalSalt"] == nil {
		salt = "null"
	}
	b.ip = identity.Hash(ip+salt, 5000)
	return h.cast(r.Context(), b)
}
