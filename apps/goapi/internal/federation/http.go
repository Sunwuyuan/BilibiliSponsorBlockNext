package federation

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/pbkdf2"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf16"

	"bsb/goapi/internal/identity"
)

var registry sync.Map

// Register installs the federation routes when BSB_FEDERATION_ORIGIN is configured.
func Register(mux *http.ServeMux, db *sql.DB, postgres bool, config map[string]any) error {
	u := os.Getenv("BSB_FEDERATION_ORIGIN")
	if u == "" {
		return nil
	}
	dir := os.Getenv("BSB_FEDERATION_DIR")
	if dir == "" {
		dir = "./federation-state"
	}
	var s *service
	if err := attempt(func() {
		s = openService(u, dir, db, postgres, config)
		for _, path := range []string{"/node", "/directory", "/replica", "/servers", "/report", "/feed", "/segmentStats", "/users/{id}", "/admin"} {
			mux.Handle("GET "+prefix+path, s)
		}
		for _, path := range []string{"/announce", "/auth", "/link", "/admin/sync", "/admin/peers", "/admin/permissions", "/admin/update"} {
			mux.Handle("POST "+prefix+path, s)
		}
	}); err != nil {
		if s != nil {
			s.cancel()
			s.db.Close()
		}
		return err
	}
	registry.Store(mux, s)
	s.workers.Go(s.backfillLoop)
	if !s.local {
		s.workers.Go(func() { s.periodically(time.Minute, s.networkTick) })
		s.workers.Go(func() { s.periodically(6*time.Hour, func() { s.locked(s.startUpdateCheck) }) })
	}
	s.workers.Go(func() { s.periodically(5*time.Second, s.scanStep) })
	return nil
}

// Close cancels network operations and waits for journal users before closing its database.
func Close(mux *http.ServeMux) {
	v, ok := registry.LoadAndDelete(mux)
	if !ok {
		return
	}
	s := v.(*service)
	s.cancel()
	s.locked(func() {})
	s.workers.Wait()
	s.closeReader()
	s.locked(func() { s.db.Close() })
}
func (s *service) periodically(delay time.Duration, run func()) {
	ticker := time.NewTicker(delay)
	defer ticker.Stop()
	for s.ctx.Err() == nil {
		attempt(run)
		select {
		case <-s.ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
func reply(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}
func fail(w http.ResponseWriter, code int, msg string) { reply(w, code, obj{"error": msg}) }
func payload(r *http.Request) any {
	if r.Body == nil {
		return obj{}
	}
	raw := must(io.ReadAll(io.LimitReader(r.Body, (1<<20)+1)))
	check(len(raw) <= 1<<20)
	r.Body.Close()
	r.Body = io.NopCloser(bytes.NewReader(raw))
	if len(raw) == 0 {
		return obj{}
	}
	if strings.HasPrefix(r.Header.Get("Content-Type"), "application/x-www-form-urlencoded") {
		values := must(url.ParseQuery(string(raw)))
		out := obj{}
		for k, list := range values {
			if len(list) == 1 {
				out[k] = list[0]
			} else {
				out[k] = list
			}
		}
		return out
	}
	return decode(raw)
}

var nonceRE = regexp.MustCompile(`^[A-Za-z0-9_-]{22,64}$`)

func (s *service) signed(r *http.Request, body any) obj {
	key := s.verifySignedKey(r, body, "")
	return obj{"key": key, "user": s.binding(key)}
}

// Management rights belong to the configured key itself, never to an account alias.
func (s *service) verifySignedKey(r *http.Request, body any, requiredKey string) string {
	raw := r.Header.Get("X-BSB-Auth")
	check(len(raw) > 0 && len(raw) <= 2048)
	h := decode(must(base64.RawURLEncoding.DecodeString(raw))).(obj)
	stamp, nonce, key := number(h["time"]), text(h["nonce"]), text(h["key"])
	check(requiredKey == "" || key == requiredKey)
	now := time.Now().UnixMilli()
	check(stamp >= now-120000 && stamp <= now+120000 && nonceRE.MatchString(nonce))
	path := r.RequestURI
	if path == "" {
		path = r.URL.RequestURI()
	}
	check(valid(key, "request", obj{"origin": s.url, "method": r.Method, "path": path, "body": body, "key": key, "time": stamp, "nonce": nonce}, h["sig"]))
	exec(s.db, "DELETE FROM nonces WHERE expires<?", now)
	check(must(exec(s.db, "INSERT OR IGNORE INTO nonces VALUES(?,?,?)", key, nonce, stamp+120000).RowsAffected()) == 1)
	return key
}
func (s *service) bySecret(v any) string {
	secret, ok := v.(string)
	minimum := int64(30)
	if n := s.config["minUserIDLength"]; n != nil {
		minimum = number(n)
	}
	check(ok && len(secret) <= 1024 && int64(len(utf16.Encode([]rune(secret)))) >= minimum)
	for i := 0; i < 5000; i++ {
		secret = digest(secret)
	}
	return secret
}
func (s *service) auth(r *http.Request, b obj) obj {
	if r.Header.Get("X-BSB-Auth") != "" {
		return s.signed(r, b)
	}
	user := s.bySecret(b["s"])
	seed := must(pbkdf2.Key(sha256.New, text(b["s"]), []byte("bsb-federation/legacy-key/v1"), 210000, 32))
	private := ed25519.NewKeyFromSeed(seed)
	key := hex.EncodeToString(private.Public().(ed25519.PublicKey))
	transaction(s.db, func(tx *sql.Tx) {
		old := first(tx, "SELECT key FROM derived_links WHERE origin=? AND user=?", s.url, user)
		if old != nil {
			check(old["key"] == key)
			return
		}
		s.append(tx, "derived", user, obj{"key": key, "acceptance": sign(private, "derived", obj{"origin": s.url, "user": user, "key": key})})
	})
	return obj{"user": user, "key": key}
}

// Wrap applies federation authentication and operator permissions to the application's write routes.
func Wrap(mux *http.ServeMux, next http.Handler) http.Handler {
	value, ok := registry.Load(mux)
	if !ok {
		return next
	}
	s := value.(*service)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := strings.ToLower(strings.TrimSuffix(r.URL.Path, "/"))
		action := map[string]string{"/api/myactivity": "activity", "/api/skipsegments": "submit", "/api/portvideo": "submit", "/api/voteonsponsortime": "vote", "/api/voteport": "vote", "/api/setusername": "name"}[path]
		if action == "" || !(r.Method == "POST" || r.Method == "GET" && action == "vote") {
			next.ServeHTTP(w, r)
			return
		}
		var denied bool
		err := attempt(func() {
			s.locked(func() {
				q := r.URL.Query()
				if r.Header.Get("X-BSB-Auth") != "" {
					body := payload(r)
					m, _ := body.(obj)
					_, has := m["userID"]
					check(r.Method == "POST" && !q.Has("userID") && len(q["adminUserID"]) <= 1 && q.Get("adminUserID") == "" && !has)
					id := text(s.signed(r, body)["user"])
					r = r.WithContext(identity.WithFederationUser(r.Context(), id))
					denied = action != "activity" && s.denied(id, action)
				} else if action != "activity" && first(s.db, "SELECT 1 FROM denied WHERE action=? LIMIT 1", action) != nil {
					v := q.Get("userID")
					if v == "" {
						m, _ := payload(r).(obj)
						v = text(m["userID"])
					}
					if v != "" {
						denied = s.denied(s.bySecret(v), action)
					}
				}
			})
		})
		if err != nil {
			fail(w, 401, "invalid or replayed authentication")
			return
		}
		if denied {
			http.Error(w, "Forbidden", 403)
			return
		}
		next.ServeHTTP(w, r)
	})
}
func (s *service) denied(id, action string) bool {
	return first(s.db, "SELECT 1 FROM denied WHERE user=? AND action=?", id, action) != nil
}

var pageRE = regexp.MustCompile(`^[1-9][0-9]{0,8}$`)
var reportPath = regexp.MustCompile(`^/(browser/?|stats/?|stats/overview/?|(userid|uuid|video)/[\w-]{1,128}/?)?$`)

func cursor(q url.Values, k string, d int64) int64 {
	if q.Get(k) == "" {
		return d
	}
	return number(must(strconv.ParseFloat(q.Get(k), 64)))
}
func (s *service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	err := attempt(func() {
		path := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, prefix), "/")
		q := r.URL.Query()
		admin := path == "/admin" || strings.HasPrefix(path, "/admin/")
		var adminBody obj
		if admin {
			if s.adminKey == "" {
				fail(w, 403, "admin_key_not_configured")
				return
			}
			if err := attempt(func() {
				adminBody = payload(r).(obj)
				s.locked(func() { s.verifySignedKey(r, adminBody, s.adminKey) })
			}); err != nil {
				fail(w, 403, "admin_signature_required")
				return
			}
			for _, k := range []string{"peersPage", "rulesPage", "blockedPage"} {
				if q.Has(k) && (len(q[k]) != 1 || !pageRE.MatchString(q.Get(k))) {
					fail(w, 400, "invalid page")
					return
				}
			}
		}
		method := r.Method
		if method == http.MethodHead {
			method = http.MethodGet
		}
		if path == "/report" && method == "GET" {
			s.report(r.Context(), w, q)
			return
		}
		if method == "GET" && strings.HasPrefix(path, "/users/") {
			reply(w, http.StatusOK, s.profile(r.Context(), strings.TrimPrefix(path, "/users/"), q))
			return
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		var result any
		code := 200
		switch method + " " + path {
		case "GET /node":
			result = s.descriptor()
		case "GET /segmentStats":
			head := last(s.db, s.url)
			result = statsPage(s.db, s.url, s.key, number(head["seq"]), head["id"], q)
		case "GET /directory":
			body := s.directory(q.Get("kind"), q.Get("after"))
			result = obj{"body": body, "sig": sign(s.key, "directory", body)}
		case "GET /replica":
			u := q.Get("origin")
			check(origin(u) && !s.blocked(s.db)[u])
			head := last(s.db, u)
			key := first(s.db, `SELECT json_extract(raw,'$.body.key') AS signer FROM events WHERE origin=? AND seq=?`, u, head["seq"])["signer"]
			body := obj{"url": s.url, "origin": u, "key": key, "height": head["seq"], "headId": head["id"]}
			result = obj{"body": body, "sig": sign(s.key, "replica", body)}
		case "GET /servers":
			result = s.servers(q)
		case "GET /feed":
			after := cursor(q, "after", 0)
			check(after >= 0)
			u := q.Get("origin")
			if u == "" {
				u = s.url
			}
			check(u == s.url || origin(u) && !s.blocked(s.db)[u])
			events := []any{}
			for _, row := range rows(s.db, "SELECT raw FROM events WHERE origin=? AND seq>? ORDER BY seq LIMIT 96", u, after) {
				events = append(events, json.RawMessage(text(row["raw"])))
			}
			result = events
		case "POST /announce":
			e := payload(r).(obj)
			b := e["body"].(obj)
			u := text(b["url"])
			check(number(b["v"]) == 1 && valid(text(b["key"]), "node", b, e["sig"]) && !s.blocked(s.db)[u])
			if s.discover(s.db, u) {
				exec(s.db, `INSERT INTO discovery(url,source) VALUES(?,'announce')`, u)
				if !s.local && len(s.pending) < 4 {
					s.pull(u, false)
				}
			}
			result = obj{"ok": true}
		case "POST /auth":
			result = s.auth(r, payload(r).(obj))
		case "POST /link":
			fail(w, 410, "use_legacy_auth")
			return
		case "GET /admin":
			result = s.adminState(q)
		case "POST /admin/update":
			check(!s.local)
			s.startUpdateCheck()
			code = 202
			result = s.adminState(q)
		case "POST /admin/sync":
			u := text(adminBody["url"])
			if s.local || first(s.db, "SELECT 1 FROM peers WHERE url=?", u) == nil || s.blocked(s.db)[u] {
				fail(w, 409, "peer unavailable for synchronization")
				return
			}
			s.pull(u, false)
			code = 202
			result = s.adminState(q)
		case "POST /admin/peers":
			b := adminBody
			u, m := text(b["url"]), text(b["mode"])
			check(origin(u) && u != s.url && slices.Contains([]string{"normal", "trusted", "blocked"}, m))
			transaction(s.db, func(tx *sql.Tx) {
				exec(tx, "INSERT INTO peers(url,mode) VALUES(?,?) ON CONFLICT(url) DO UPDATE SET mode=excluded.mode", u, m)
				if m != "blocked" {
					exec(tx, "DELETE FROM settings WHERE k IN (?,?)", "banReason:"+u, "bannedAt:"+u)
				}
				exec(tx, `INSERT INTO discovery(url,source) VALUES(?,'manual') ON CONFLICT(url) DO UPDATE SET source='manual',retry=0`, u)
				exec(tx, "INSERT INTO settings VALUES('policyRev','1') ON CONFLICT(k) DO UPDATE SET v=v+1")
			})
			result = s.adminState(q)
		case "POST /admin/permissions":
			b := adminBody
			id, action, allow := text(b["user"]), text(b["action"]), b["allow"].(bool)
			check(publicID.MatchString(id) && slices.Contains([]string{"submit", "vote", "name"}, action))
			if allow {
				exec(s.db, "DELETE FROM denied WHERE user=? AND action=?", id, action)
			} else {
				exec(s.db, "INSERT OR IGNORE INTO denied VALUES(?,?)", id, action)
			}
			result = s.adminState(q)
		default:
			http.NotFound(w, r)
			return
		}
		reply(w, code, result)
	})
	if err != nil {
		fail(w, 400, "Invalid request, credentials, or conflicting registration")
	}
}
func (s *service) report(ctx context.Context, w http.ResponseWriter, q url.Values) {
	server, path := q.Get("server"), q.Get("path")
	s.locked(func() {
		check(!s.local && !s.blocked(s.db)[server] && first(s.db, "SELECT 1 FROM peers WHERE url=? AND key IS NOT NULL", server) != nil)
	})
	check(len(path) <= 4096 && strings.HasPrefix(path, "/") && !strings.HasPrefix(path, "//"))
	u := must(url.Parse(path))
	check(reportPath.MatchString(u.EscapedPath()))
	escaped := strings.TrimSuffix(u.EscapedPath(), "/")
	if escaped == "" || escaped == "/stats" {
		s.servePeerRankingReport(ctx, w, server, u)
		return
	}
	// The site now includes journal records by default. A single-peer report
	// must not re-import that peer's copy of a third node's data.
	params := u.Query()
	params.Set("local", "1")
	u.RawQuery = params.Encode()
	reqURI := u.RequestURI()
	if strings.HasPrefix(escaped, "/userid/") {
		rawID, _ := url.PathUnescape(strings.TrimPrefix(escaped, "/userid/"))
		if db, err := s.readDB(); err == nil {
			_ = attempt(func() {
				tx := must(db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true}))
				defer tx.Rollback()
				canon := s.loadIdentityIndex(tx).canonical(rawID)
				if canon != "" && canon != rawID {
					rewritten := *u
					rewritten.Path = "/userid/" + canon + "/"
					rewritten.RawPath = ""
					reqURI = rewritten.RequestURI()
				}
			})
		}
	}
	data, err := s.readPeer(server, "/api/site"+reqURI, 512<<10, nil)
	if err != nil {
		if peerError(err) == 404 {
			fail(w, 404, "report unavailable")
			return
		}
		if fallback, ok := s.fallbackJournalReport(ctx, server, u); ok {
			if text(fallback["kind"]) == "missing" {
				fail(w, 404, "report unavailable")
				return
			}
			reply(w, 200, fallback)
			return
		}
		fail(w, peerError(err), "report unavailable")
		return
	}
	if doc, ok := data.(obj); ok {
		data = s.deduplicatePeerReport(ctx, server, doc)
	}
	reply(w, 200, data)
}
func (s *service) peerView(p obj, admin bool, blocked map[string]bool) obj {
	u := text(p["url"])
	remote := setting(s.db, "remoteHeight:"+u)
	r := obj{"url": u, "key": p["key"], "height": last(s.db, u)["seq"], "remoteHeight": remote, "lastPull": nullable(setting(s.db, "lastPull:"+u)), "pulling": s.pending[u] != nil, "error": p["error"]}
	r["segmentStats"] = first(s.db, `SELECT revision,active,synced FROM stats_cursor WHERE origin=? ORDER BY active LIMIT 1`, u)
	r["segmentStatsError"] = setting(s.db, "statsError:"+u)
	if admin {
		r["mode"] = p["mode"]
		r["blocks"] = decode([]byte(text(p["blocks"])))
		r["blocked"] = blocked[u]
		if blocked[u] {
			r["banReason"] = setting(s.db, "banReason:"+u)
			r["bannedAt"] = setting(s.db, "bannedAt:"+u)
		}
		r["announceError"] = nullable(setting(s.db, "announceError:"+u))
		r["source"] = p["source"]
		r["relay"] = nullable(setting(s.db, "relay:"+u))
		r["headId"] = last(s.db, u)["id"]
		r["remoteHeadId"] = setting(s.db, "remoteHead:"+u)
		if remote != nil {
			r["remoteHeight"] = must(strconv.ParseInt(text(remote), 10, 64))
		}
	}
	return r
}
func window(page, size, total int) (int, int, int) {
	page = min(page, max(1, (total+size-1)/size))
	start := (page - 1) * size
	return start, min(start+size, total), page
}
func (s *service) servers(q url.Values) any {
	blocked := s.blocked(s.db)
	items := []obj{{"url": s.url, "local": true, "key": s.pub, "height": last(s.db, s.url)["seq"], "error": nullable(setting(s.db, "scanError"))}}
	for _, p := range peers(s.db) {
		if !blocked[text(p["url"])] {
			items = append(items, s.peerView(p, false, blocked))
		}
	}
	if !q.Has("page") {
		return items
	}
	p, size := cursor(q, "page", 0), cursor(q, "size", 25)
	check(p > 0 && (size == 10 || size == 25 || size == 50))
	term := strings.ToLower(strings.TrimSpace(q.Get("q")))
	items = slices.DeleteFunc(items, func(it obj) bool {
		u := text(it["url"])
		return q.Get("origin") != "" && q.Get("origin") != u || !(strings.Contains(strings.ToLower(u), term) || strings.Contains(text(it["key"]), term))
	})
	a, b, page := window(int(p), int(size), len(items))
	return obj{"items": items[a:b], "total": len(items), "page": page}
}
func (s *service) adminState(q url.Values) obj {
	blocked := s.blocked(s.db)
	pagination := obj{}
	bounds := func(k string, n int) (int, int) {
		if !q.Has(k + "Page") {
			return 0, n
		}
		a, b, p := window(int(cursor(q, k+"Page", 1)), 25, n)
		pagination[k] = obj{"page": p, "pages": max(1, (n+24)/25), "total": n}
		return a, b
	}
	list := adminPeers(s.db)
	metrics := map[string]int{"all": len(list), "blocked": 0, "error": 0, "pending": 0, "synced": 0, "relay": 0, "behind": 0}
	term, filter := strings.ToLower(strings.TrimSpace(q.Get("q"))), q.Get("filter")
	list = slices.DeleteFunc(list, func(p obj) bool {
		u := text(p["url"])
		status := "synced"
		switch {
		case blocked[u]:
			status = "blocked"
		case p["error"] != nil:
			status = "error"
		case p["relay"] != nil && p["relay"] != "":
			status = "relay"
		case p["remote"] == nil:
			status = "pending"
		case number(p["height"]) < number(p["remote"]):
			status = "behind"
		}
		metrics[status]++
		return filter != "" && filter != "all" && filter != status || !strings.Contains(u, term) && !strings.Contains(text(p["key"]), term)
	})
	a, b := bounds("peers", len(list))
	pv := []obj{}
	for _, p := range list[a:b] {
		pv = append(pv, s.peerView(p, true, blocked))
	}
	bs := make([]string, 0, len(blocked))
	for u := range blocked {
		bs = append(bs, u)
	}
	sort.Strings(bs)
	a, b = bounds("blocked", len(bs))
	bs = bs[a:b]
	n := int(number(first(s.db, "SELECT COUNT(*) AS n FROM denied")["n"]))
	a, b = bounds("rules", n)
	return obj{"self": s.url, "networkEnabled": !s.local, "scanError": nullable(setting(s.db, "scanError")), "pagination": pagination, "peers": pv, "blocked": bs, "rules": rows(s.db, "SELECT user,action FROM denied ORDER BY user,action LIMIT ? OFFSET ?", b-a, a),
		"metrics": metrics, "head": last(s.db, s.url), "protocol": protocolVersion, "format": eventVersion, "update": s.update}
}
