// Package ports serves Bilibili to YouTube video bindings.
package ports

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"math"
	"mime"
	"net"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	shared "bsb/goapi/internal/cache"
	"bsb/goapi/internal/federation"
	"bsb/goapi/internal/identity"
)

type service struct {
	mux     *http.ServeMux
	db      *sql.DB
	pg      bool
	private string
	cfg     map[string]any
	client  *http.Client
	cache   cache
	views   *viewQueue
}
type result struct {
	code  int
	value any
}
type params map[string]any
type endpoint func(*http.Request, params) (result, error)

func Register(mux *http.ServeMux, db, privateDB *sql.DB, postgres bool, config map[string]any) {
	s := newService(db, postgres, config)
	s.mux = mux
	s.register(mux)
}
func newService(db *sql.DB, postgres bool, config map[string]any) service {
	s := service{db: db, pg: postgres, private: "privateDB.", cfg: config, client: http.DefaultClient, cache: newCache(config), views: newViewQueue(3 * time.Second)}
	if postgres {
		s.private = "private."
	}
	return s
}
func (s service) register(mux *http.ServeMux) {
	for path, fn := range map[string]endpoint{"GET /api/portVideo": s.get, "GET /api/portVideo/{prefix}": s.getHash, "POST /api/portVideo": s.submit, "POST /api/votePort": s.vote, "POST /api/updatePortedSegments": s.refresh} {
		mux.HandleFunc(path, func(w http.ResponseWriter, r *http.Request) {
			p := params{}
			var out result
			var err error
			if r.Method == "POST" {
				if s.cfg["mode"] == "mirror" || s.cfg["mode"] == "community-mirror" {
					w.Header().Set("Allow", "GET, HEAD, OPTIONS")
					write(w, result{405, params{"error": "read_only_mirror", "message": "This node does not accept writes"}})
					return
				}
				if s.cfg["readOnly"] == true {
					write(w, result{500, http.StatusText(500)})
					return
				}
				media, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
				if media == "application/json" {
					var b []byte
					b, err = io.ReadAll(http.MaxBytesReader(w, r.Body, 100<<10))
					if err != nil {
						write(w, result{413, http.StatusText(413)})
						return
					}
					if len(b) > 0 && json.Unmarshal(b, &p) != nil {
						write(w, result{400, http.StatusText(400)})
						return
					}
				}
			}
			out, err = fn(r, p)
			if err != nil {
				log.Printf("port endpoint %s: %v", path, err)
				out = result{500, http.StatusText(500)}
			}
			write(w, out)
		})
	}
}
func write(w http.ResponseWriter, out result) {
	switch v := out.value.(type) {
	case nil:
		w.WriteHeader(out.code)
	case string:
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(out.code)
		io.WriteString(w, v)
	default:
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(out.code)
		json.NewEncoder(w).Encode(v)
	}
}
func text(v any) string    { x, _ := v.(string); return x }
func number(v any) float64 { n, _ := strconv.ParseFloat(fmt.Sprint(v), 64); return n }
func (s service) short(id string) bool {
	min := 30
	if n := s.cfg["minUserIDLength"]; n != nil {
		min = int(number(n))
	}
	return len(utf16.Encode([]rune(id))) < min
}
func hash(value string, n int) string { return identity.Hash(value, n) }
func uuid(suffix string, rounds int, fields ...any) string {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(fields)
	return hash(strings.TrimSuffix(b.String(), "\n"), rounds) + suffix
}
func (s service) ip(r *http.Request) string {
	ip := strings.TrimSpace(strings.Split(r.Header.Get("X-Forwarded-For"), ",")[0])
	if ip == "" {
		ip, _, _ = net.SplitHostPort(r.RemoteAddr)
		if ip == "" {
			ip = "0.0.0.0"
		}
	}
	if s.cfg["mode"] == "test" {
		ip = "127.0.0.1"
	}
	salt := "null"
	if s.cfg["globalSalt"] != nil {
		salt = text(s.cfg["globalSalt"])
	}
	return hash(ip+salt, 5000)
}
func accountInput(r *http.Request, raw any) string {
	if id := identity.FederationUser(r.Context()); id != "" {
		return id
	}
	return text(raw)
}
func publicUser(r *http.Request, raw string) string {
	if id := identity.FederationUser(r.Context()); id != "" {
		return id
	}
	return hash(raw, 5000)
}

var bv = regexp.MustCompile(`^BV[0-9A-Za-z]{10}$`)
var cidPattern = regexp.MustCompile(`^[1-9][0-9]*$`)

func cidValue(v any) string {
	switch x := v.(type) {
	case string:
		if cidPattern.MatchString(x) {
			return x
		}
	case float64:
		if x > 0 && x <= 9007199254740991 && math.Trunc(x) == x {
			return strconv.FormatInt(int64(x), 10)
		}
	}
	return ""
}

type binding struct {
	BV     string `json:"bvID"`
	CID    string `json:"cid"`
	YT     string `json:"ytbID"`
	UUID   string `json:"UUID"`
	Votes  int    `json:"votes"`
	Locked int    `json:"locked"`
}

const columns = `"bvID",cid,"ytbID","UUID",votes,locked`
const visible = `hidden=0 AND votes > -2`

type scanner interface{ Scan(...any) error }

func (b *binding) scan(row scanner, extra ...any) error {
	return row.Scan(append([]any{&b.BV, &b.CID, &b.YT, &b.UUID, &b.Votes, &b.Locked}, extra...)...)
}
func (s service) get(r *http.Request, _ params) (result, error) {
	q := r.URL.Query()
	if q.Has("cid") && (len(q["cid"]) != 1 || cidValue(q.Get("cid")) == "") {
		return result{400, "cid有误"}, nil
	}
	id := q.Get("videoID")
	if !bv.MatchString(id) || len(q["videoID"]) != 1 {
		return result{400, "无效BV号"}, nil
	}
	list, err := s.bindings(r.Context(), id, false)
	if err != nil {
		return result{}, err
	}
	for _, b := range list {
		if !q.Has("cid") || b.CID == q.Get("cid") {
			return result{200, b}, nil
		}
	}
	return result{404, "Not Found"}, nil
}

type cachedRecord struct {
	binding
	Hidden       int     `json:"hidden"`
	BiliDuration float64 `json:"biliDuration"`
	YTDuration   float64 `json:"ytbDuration"`
	User         string  `json:"userID"`
	Agent        *string `json:"userAgent"`
}

func (s service) bindings(ctx context.Context, id string, byHash bool) ([]binding, error) {
	key := "port.video.v1.videoID." + id
	query := `SELECT ` + columns + `,hidden,"biliDuration","ytbDuration","userID","userAgent" FROM "portVideo" WHERE "bvID"=$1 AND ` + visible
	arg := id
	if byHash {
		query = `SELECT ` + columns + ` FROM "portVideo" WHERE "hashedBvID" LIKE $1 AND ` + visible
		arg = id + "%"
		key = "port.video.v1." + id
		if len(id) != 3 {
			key = ""
		}
	}
	store := shared.FromContext(ctx)
	if key != "" {
		if raw, e := store.Get(ctx, key); e == nil {
			var hits []binding
			if json.Unmarshal(raw, &hits) == nil && hits != nil {
				return hits, nil
			}
		}
	}
	rows, err := s.db.QueryContext(ctx, query, arg)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []binding{}
	records := []cachedRecord{}
	for rows.Next() {
		var rec cachedRecord
		var extra []any
		if !byHash {
			extra = []any{&rec.Hidden, &rec.BiliDuration, &rec.YTDuration, &rec.User, &rec.Agent}
		}
		if err := rec.scan(rows, extra...); err != nil {
			return nil, err
		}
		list = append(list, rec.binding)
		if !byHash {
			records = append(records, rec)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	list, records = s.mergeFederatedPorts(ctx, id, byHash, list, records)
	if key != "" {
		var value any = list
		if !byHash {
			value = records
		}
		cfg, _ := s.cfg["redis"].(map[string]any)
		ttl := number(cfg["expiryTime"])
		if ttl <= 0 {
			ttl = 86400
		}
		if raw, e := json.Marshal(value); e == nil {
			_ = store.Set(ctx, key, raw, time.Duration(ttl)*time.Second)
		}
	}
	return list, nil
}
func (s service) getHash(r *http.Request, _ params) (result, error) {
	list, err := s.bindings(r.Context(), r.PathValue("prefix"), true)
	if err != nil {
		return result{}, err
	}
	q := r.URL.Query()
	if !q.Has("page") && !q.Has("pageSize") {
		return result{200, list}, nil
	}
	page, size := 1, 25
	for key, ptr := range map[string]*int{"page": &page, "pageSize": &size} {
		if q.Has(key) {
			v := q.Get(key)
			if len(q[key]) != 1 || len(v) > 9 || !cidPattern.MatchString(v) {
				return result{400, "Invalid pagination parameters."}, nil
			}
			*ptr, _ = strconv.Atoi(v)
		}
	}
	if size > 100 {
		return result{400, "Invalid pagination parameters."}, nil
	}
	start := min((page-1)*size, len(list))
	return result{200, params{"items": list[start:min(start+size, len(list))], "pagination": params{"page": page, "pageSize": size, "total": len(list), "pages": (len(list) + size - 1) / size}}}, nil
}
func (s service) transaction(ctx context.Context, bvid string, fn func(*sql.Tx) (result, error)) (result, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return result{}, err
	}
	defer tx.Rollback()
	if s.pg {
		if _, err = tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock(928461,hashtext($1))`, bvid); err != nil {
			return result{}, err
		}
	}
	out, err := fn(tx)
	if err != nil {
		return result{}, err
	}
	return out, tx.Commit()
}

func (s service) mergeFederatedPorts(ctx context.Context, id string, byHash bool, list []binding, records []cachedRecord) ([]binding, []cachedRecord) {
	var remote []federation.SharedPort
	var err error
	if byHash {
		remote, err = federation.PortsByHashPrefix(ctx, s.mux, id)
	} else {
		remote, err = federation.PortsByVideo(ctx, s.mux, id)
	}
	if err != nil || len(remote) == 0 {
		return list, records
	}
	seen := make(map[string]bool, len(list))
	for _, b := range list {
		seen[b.UUID] = true
	}
	var checkIDs []any
	var marks []string
	for _, p := range remote {
		if !seen[p.UUID] {
			checkIDs = append(checkIDs, p.UUID)
			marks = append(marks, fmt.Sprintf("$%d", len(checkIDs)))
		}
	}
	if len(checkIDs) > 0 {
		rs, qErr := s.db.QueryContext(ctx, `SELECT "UUID" FROM "portVideo" WHERE "UUID" IN (`+strings.Join(marks, ",")+`)`, checkIDs...)
		if qErr == nil {
			for rs.Next() {
				var u string
				if rs.Scan(&u) == nil {
					seen[u] = true
				}
			}
			rs.Close()
		}
	}
	for _, p := range remote {
		if seen[p.UUID] {
			continue
		}
		seen[p.UUID] = true
		b := binding{BV: p.Video, CID: p.CID, YT: p.Youtube, UUID: p.UUID, Votes: p.Votes, Locked: 0}
		list = append(list, b)
		if !byHash {
			records = append(records, cachedRecord{binding: b, User: p.User})
		}
	}
	return list, records
}
