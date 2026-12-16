package federation

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	neturl "net/url"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"bsb/goapi/internal/storage"
)

type SharedSegment struct {
	Origin      string
	UUID        string
	User        string
	Video       string
	VideoHash   string
	CID         string
	Start       float64
	End         float64
	Category    string
	Action      string
	Votes       int
	SubmittedAt int64
	UpdatedAt   int64
}

type SharedPort struct {
	Origin      string
	UUID        string
	User        string
	Video       string
	VideoHash   string
	Youtube     string
	CID         string
	Votes       int
	SubmittedAt int64
	UpdatedAt   int64
}

type UserMatch struct {
	UserName string `json:"userName"`
	UserID   string `json:"userID"`
}

func serviceFor(mux *http.ServeMux) *service {
	if mux == nil {
		return nil
	}
	v, ok := registry.Load(mux)
	if !ok {
		return nil
	}
	return v.(*service)
}

// SetCacheInvalidator registers a callback invoked after remote federation events
// mutate segment or port bindings so Redis/in-memory caches stay coherent.
func SetCacheInvalidator(mux *http.ServeMux, fn func(ctx context.Context, segmentVideos []string, portVideos []string)) {
	s := serviceFor(mux)
	if s == nil {
		return
	}
	s.locked(func() { s.invalidator = fn })
}

func (s *service) readDB() (*sql.DB, error) {
	s.readerMu.Lock()
	defer s.readerMu.Unlock()
	if s.reader != nil {
		return s.reader, nil
	}
	db, err := sql.Open("sqlite3", s.community.dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(4)
	s.reader = db
	return db, nil
}

func (s *service) closeReader() {
	s.readerMu.Lock()
	r := s.reader
	s.reader = nil
	s.readerMu.Unlock()
	if r != nil {
		_ = r.Close()
	}
}

func (s *service) ensureMaterializedSync(maxImmediate int64) {
	if text(setting(s.db, "materializedVersion")) == "1" {
		return
	}
	total := number(first(s.db, "SELECT COUNT(*) AS n FROM events")["n"])
	if total == 0 {
		set(s.db, "materializedVersion", "1")
		set(s.db, "materializedCursor", "0")
		return
	}
	if total <= maxImmediate {
		for !s.backfillBatch(4000) {
		}
	}
}

func (s *service) backfillBatch(limit int) bool {
	var done bool
	s.locked(func() {
		if text(setting(s.db, "materializedVersion")) == "1" {
			done = true
			return
		}
		cursor, _ := strconv.ParseInt(text(setting(s.db, "materializedCursor")), 10, 64)
		batch := rows(s.db, "SELECT n,raw FROM events WHERE n>? ORDER BY n LIMIT ?", cursor, limit)
		transaction(s.db, func(tx *sql.Tx) {
			var lastN int64 = cursor
			for _, r := range batch {
				lastN = number(r["n"])
				e, ok := decode([]byte(text(r["raw"]))).(obj)
				if !ok {
					continue
				}
				b, ok := e["body"].(obj)
				if !ok {
					continue
				}
				k := text(b["kind"])
				if k != "derived" && k != "link" {
					projectObject(tx, b)
				}
			}
			set(tx, "materializedCursor", strconv.FormatInt(lastN, 10))
			if len(batch) < limit {
				set(tx, "materializedVersion", "1")
				done = true
			}
		})
	})
	return done
}

func (s *service) backfillLoop() {
	for s.ctx.Err() == nil {
		var done bool
		_ = attempt(func() { done = s.backfillBatch(4000) })
		if done {
			return
		}
		select {
		case <-s.ctx.Done():
			return
		case <-time.After(10 * time.Millisecond):
		}
	}
}

func nextHexPrefix(prefix string) string {
	b := []byte(strings.ToLower(prefix))
	for i := len(b) - 1; i >= 0; i-- {
		switch {
		case b[i] >= '0' && b[i] < '9':
			b[i]++
			return string(b[:i+1])
		case b[i] == '9':
			b[i] = 'a'
			return string(b[:i+1])
		case b[i] >= 'a' && b[i] < 'f':
			b[i]++
			return string(b[:i+1])
		}
	}
	return "g"
}

type identityIndex struct {
	blocked     map[string]bool
	deniedSub   map[string]bool
	deniedName  map[string]bool
	toCanonical map[string]string
	equivalents map[string][]string
}

func (s *service) loadIdentityIndex(db store) identityIndex {
	blocked := s.blocked(db)
	idx := identityIndex{
		blocked:     blocked,
		deniedSub:   map[string]bool{},
		deniedName:  map[string]bool{},
		toCanonical: map[string]string{},
		equivalents: map[string][]string{},
	}
	for _, r := range rows(db, "SELECT user,action FROM denied WHERE action IN ('submit','name')") {
		u := text(r["user"])
		if text(r["action"]) == "submit" {
			idx.deniedSub[u] = true
		} else {
			idx.deniedName[u] = true
		}
	}
	trusted := []any{s.url}
	for _, p := range rows(db, "SELECT url FROM peers WHERE mode='trusted'") {
		u := text(p["url"])
		if !blocked[u] && u != s.url {
			trusted = append(trusted, u)
		}
	}
	addEq := func(canon, alias string) {
		if alias == "" {
			return
		}
		if !slices.Contains(idx.equivalents[canon], alias) {
			idx.equivalents[canon] = append(idx.equivalents[canon], alias)
		}
	}
	for _, r := range rows(db, "SELECT origin,key,user,native FROM derived_links WHERE origin IN ("+marks(len(trusted))+") ORDER BY origin=? DESC,seq ASC", append(trusted, s.url)...) {
		u := text(r["user"])
		k := text(r["key"])
		n := text(r["native"])
		if u == "" {
			continue
		}
		if _, exists := idx.toCanonical[n]; !exists && n != "" {
			idx.toCanonical[n] = u
		}
		if _, exists := idx.toCanonical[k]; !exists && k != "" {
			idx.toCanonical[k] = u
		}
		idx.toCanonical[u] = u
		addEq(u, u)
		addEq(u, n)
		addEq(u, k)
	}
	return idx
}

func (idx identityIndex) canonical(id string) string {
	if c := idx.toCanonical[id]; c != "" {
		return c
	}
	if c := idx.toCanonical[account(id)]; c != "" {
		return c
	}
	return id
}

func (idx identityIndex) expand(id string) (string, []string) {
	c := idx.canonical(id)
	out := []string{c}
	for _, eq := range idx.equivalents[c] {
		if !slices.Contains(out, eq) {
			out = append(out, eq)
		}
	}
	if !slices.Contains(out, id) {
		out = append(out, id)
	}
	if publicID.MatchString(id) {
		nat := account(id)
		if !slices.Contains(out, nat) {
			out = append(out, nat)
		}
	}
	return c, out
}

func (s *service) shadowBannedSet(ctx context.Context, users []string) (map[string]bool, error) {
	out := map[string]bool{}
	if s.app == nil || len(users) == 0 {
		return out, nil
	}
	unique := make([]string, 0, len(users))
	seen := map[string]bool{}
	for _, u := range users {
		if u != "" && u != "PORT" && !seen[u] {
			seen[u] = true
			unique = append(unique, u)
		}
	}
	if len(unique) == 0 {
		return out, nil
	}
	_, err := storage.ReadPublic(ctx, s.app, func(ctx context.Context, q storage.ReadQueries) (struct{}, error) {
		for start := 0; start < len(unique); start += 128 {
			batch := unique[start:min(len(unique), start+128)]
			args := make([]any, len(batch))
			placeholders := make([]string, len(batch))
			for i, u := range batch {
				args[i] = u
				placeholders[i] = fmt.Sprintf("$%d", i+1)
			}
			rs, err := q.QueryContext(ctx, `SELECT "userID" FROM "shadowBannedUsers" WHERE "userID" IN (`+strings.Join(placeholders, ",")+`)`, args...)
			if err != nil {
				return struct{}{}, err
			}
			for rs.Next() {
				var id string
				if err := rs.Scan(&id); err != nil {
					rs.Close()
					return struct{}{}, err
				}
				out[id] = true
			}
			if err := rs.Err(); err != nil {
				rs.Close()
				return struct{}{}, err
			}
			rs.Close()
		}
		return struct{}{}, nil
	})
	return out, err
}

func (s *service) queryRemoteSegments(ctx context.Context, where string, args ...any) ([]SharedSegment, error) {
	db, err := s.readDB()
	if err != nil {
		return nil, err
	}
	var list []SharedSegment
	err = attempt(func() {
		tx := must(db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true}))
		defer tx.Rollback()
		idx := s.loadIdentityIndex(tx)
		q := `SELECT origin,uuid,user,video,video_hash,cid,start,finish,category,action,votes,submitted_at,updated_at
			FROM fed_segments WHERE active=1 AND votes>-2 AND origin!=? AND (` + where + `)`
		rawRows := collect(must(tx.QueryContext(ctx, q, append([]any{s.url}, args...)...)))
		byUUID := map[string]SharedSegment{}
		var candidateUsers []string
		for _, r := range rawRows {
			orig := text(r["origin"])
			if idx.blocked[orig] {
				continue
			}
			rawUser := text(r["user"])
			canon := idx.canonical(rawUser)
			if idx.deniedSub[rawUser] || idx.deniedSub[canon] {
				continue
			}
			start, _ := strconv.ParseFloat(fmt.Sprint(r["start"]), 64)
			end, _ := strconv.ParseFloat(fmt.Sprint(r["finish"]), 64)
			seg := SharedSegment{
				Origin:      orig,
				UUID:        text(r["uuid"]),
				User:        canon,
				Video:       text(r["video"]),
				VideoHash:   text(r["video_hash"]),
				CID:         text(r["cid"]),
				Start:       start,
				End:         end,
				Category:    text(r["category"]),
				Action:      text(r["action"]),
				Votes:       int(number(r["votes"])),
				SubmittedAt: number(r["submitted_at"]),
				UpdatedAt:   number(r["updated_at"]),
			}
			if cur, exists := byUUID[seg.UUID]; exists {
				if seg.Votes < cur.Votes || (seg.Votes == cur.Votes && seg.UpdatedAt < cur.UpdatedAt) || (seg.Votes == cur.Votes && seg.UpdatedAt == cur.UpdatedAt && seg.Origin >= cur.Origin) {
					continue
				}
			}
			byUUID[seg.UUID] = seg
			candidateUsers = append(candidateUsers, rawUser, canon)
		}
		if len(byUUID) == 0 {
			return
		}
		banned, banErr := s.shadowBannedSet(ctx, candidateUsers)
		if banErr != nil {
			panic(banErr)
		}
		list = make([]SharedSegment, 0, len(byUUID))
		for _, seg := range byUUID {
			if !banned[seg.User] {
				list = append(list, seg)
			}
		}
		sort.Slice(list, func(i, j int) bool {
			if list[i].Start != list[j].Start {
				return list[i].Start < list[j].Start
			}
			return list[i].UUID < list[j].UUID
		})
	})
	return list, err
}

func SegmentsByHashPrefix(ctx context.Context, mux *http.ServeMux, prefix string) ([]SharedSegment, error) {
	s := serviceFor(mux)
	if s == nil || prefix == "" {
		return nil, nil
	}
	low := strings.ToLower(prefix)
	return s.queryRemoteSegments(ctx, "video_hash>=? AND video_hash<?", low, nextHexPrefix(low))
}

func SegmentsByVideo(ctx context.Context, mux *http.ServeMux, video string) ([]SharedSegment, error) {
	s := serviceFor(mux)
	if s == nil || video == "" {
		return nil, nil
	}
	return s.queryRemoteSegments(ctx, "video=?", video)
}

func SegmentByUUID(ctx context.Context, mux *http.ServeMux, id string) (*SharedSegment, error) {
	s := serviceFor(mux)
	if s == nil || id == "" {
		return nil, nil
	}
	items, err := s.queryRemoteSegments(ctx, "uuid=?", id)
	if err != nil || len(items) == 0 {
		return nil, err
	}
	return &items[0], nil
}

func (s *service) queryRemotePorts(ctx context.Context, where string, args ...any) ([]SharedPort, error) {
	db, err := s.readDB()
	if err != nil {
		return nil, err
	}
	var list []SharedPort
	err = attempt(func() {
		tx := must(db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true}))
		defer tx.Rollback()
		idx := s.loadIdentityIndex(tx)
		q := `SELECT origin,uuid,user,video,video_hash,youtube,cid,votes,submitted_at,updated_at
			FROM fed_ports WHERE active=1 AND votes>-2 AND origin!=? AND (` + where + `)`
		rawRows := collect(must(tx.QueryContext(ctx, q, append([]any{s.url}, args...)...)))
		byUUID := map[string]SharedPort{}
		var candidateUsers []string
		for _, r := range rawRows {
			orig := text(r["origin"])
			if idx.blocked[orig] {
				continue
			}
			rawUser := text(r["user"])
			canon := idx.canonical(rawUser)
			if idx.deniedSub[rawUser] || idx.deniedSub[canon] {
				continue
			}
			p := SharedPort{
				Origin:      orig,
				UUID:        text(r["uuid"]),
				User:        canon,
				Video:       text(r["video"]),
				VideoHash:   text(r["video_hash"]),
				Youtube:     text(r["youtube"]),
				CID:         text(r["cid"]),
				Votes:       int(number(r["votes"])),
				SubmittedAt: number(r["submitted_at"]),
				UpdatedAt:   number(r["updated_at"]),
			}
			if cur, exists := byUUID[p.UUID]; exists {
				if p.Votes < cur.Votes || (p.Votes == cur.Votes && p.UpdatedAt < cur.UpdatedAt) || (p.Votes == cur.Votes && p.UpdatedAt == cur.UpdatedAt && p.Origin >= cur.Origin) {
					continue
				}
			}
			byUUID[p.UUID] = p
			candidateUsers = append(candidateUsers, rawUser, canon)
		}
		if len(byUUID) == 0 {
			return
		}
		banned, banErr := s.shadowBannedSet(ctx, candidateUsers)
		if banErr != nil {
			panic(banErr)
		}
		list = make([]SharedPort, 0, len(byUUID))
		for _, p := range byUUID {
			if !banned[p.User] {
				list = append(list, p)
			}
		}
		sort.Slice(list, func(i, j int) bool {
			if list[i].Votes != list[j].Votes {
				return list[i].Votes > list[j].Votes
			}
			return list[i].UUID < list[j].UUID
		})
	})
	return list, err
}

func PortsByVideo(ctx context.Context, mux *http.ServeMux, video string) ([]SharedPort, error) {
	s := serviceFor(mux)
	if s == nil || video == "" {
		return nil, nil
	}
	return s.queryRemotePorts(ctx, "video=?", video)
}

func PortsByHashPrefix(ctx context.Context, mux *http.ServeMux, prefix string) ([]SharedPort, error) {
	s := serviceFor(mux)
	if s == nil || prefix == "" {
		return nil, nil
	}
	low := strings.ToLower(prefix)
	return s.queryRemotePorts(ctx, "video_hash>=? AND video_hash<?", low, nextHexPrefix(low))
}

func PortByUUID(ctx context.Context, mux *http.ServeMux, id string) (*SharedPort, error) {
	s := serviceFor(mux)
	if s == nil || id == "" {
		return nil, nil
	}
	items, err := s.queryRemotePorts(ctx, "uuid=?", id)
	if err != nil || len(items) == 0 {
		return nil, err
	}
	return &items[0], nil
}

func EquivalentUsers(ctx context.Context, mux *http.ServeMux, userID string) (string, []string) {
	s := serviceFor(mux)
	if s == nil || userID == "" {
		return userID, []string{userID}
	}
	db, err := s.readDB()
	if err != nil {
		return userID, []string{userID}
	}
	var canon string
	var all []string
	if attempt(func() {
		tx := must(db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true}))
		defer tx.Rollback()
		idx := s.loadIdentityIndex(tx)
		canon, all = idx.expand(userID)
	}) != nil || canon == "" {
		return userID, []string{userID}
	}
	return canon, all
}

func Username(ctx context.Context, mux *http.ServeMux, userID string) (string, error) {
	s := serviceFor(mux)
	if s == nil || userID == "" {
		return "", nil
	}
	db, err := s.readDB()
	if err != nil {
		return "", err
	}
	var found string
	err = attempt(func() {
		tx := must(db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true}))
		defer tx.Rollback()
		idx := s.loadIdentityIndex(tx)
		canon, ids := idx.expand(userID)
		if idx.deniedName[userID] || idx.deniedName[canon] {
			return
		}
		trustedMap := map[string]bool{s.url: true}
		for _, p := range rows(tx, "SELECT url FROM peers WHERE mode='trusted'") {
			u := text(p["url"])
			if !idx.blocked[u] {
				trustedMap[u] = true
			}
		}
		args := make([]any, len(ids))
		for i, id := range ids {
			args[i] = id
		}
		rs := collect(must(tx.QueryContext(ctx, "SELECT origin,user,name,updated_at,seq FROM fed_names WHERE user IN ("+marks(len(ids))+") AND origin!=? ORDER BY updated_at DESC,seq DESC", append(args, s.url)...)))
		var bestTrusted, bestNormal string
		for _, r := range rs {
			orig := text(r["origin"])
			u := text(r["user"])
			if idx.blocked[orig] || idx.deniedName[u] {
				continue
			}
			n := text(r["name"])
			if n == "" {
				continue
			}
			if trustedMap[orig] && bestTrusted == "" {
				bestTrusted = n
			} else if bestNormal == "" {
				bestNormal = n
			}
		}
		candidate := bestTrusted
		if candidate == "" {
			candidate = bestNormal
		}
		if candidate == "" {
			return
		}
		banned, banErr := s.shadowBannedSet(ctx, ids)
		if banErr != nil {
			panic(banErr)
		}
		for _, id := range ids {
			if banned[id] {
				return
			}
		}
		found = candidate
	})
	return found, err
}

func SearchUsers(ctx context.Context, mux *http.ServeMux, name string, exact bool, limit int) ([]UserMatch, error) {
	s := serviceFor(mux)
	if s == nil || name == "" || limit <= 0 {
		return nil, nil
	}
	db, err := s.readDB()
	if err != nil {
		return nil, err
	}
	var out []UserMatch
	err = attempt(func() {
		tx := must(db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true}))
		defer tx.Rollback()
		idx := s.loadIdentityIndex(tx)
		pred := "name = ?"
		arg := name
		if !exact {
			pred = `name LIKE ? ESCAPE '\'`
			arg = "%" + strings.NewReplacer(`\`, `\\`, `_`, `\_`, `%`, `\%`).Replace(name) + "%"
		}
		rs := collect(must(tx.QueryContext(ctx, "SELECT origin,user,name,updated_at FROM fed_names WHERE name!='' AND origin!=? AND "+pred+" ORDER BY updated_at DESC LIMIT ?", s.url, arg, limit*4)))
		type candidate struct {
			canon string
			raw   string
			name  string
		}
		var cands []candidate
		seen := map[string]bool{}
		var users []string
		for _, r := range rs {
			orig := text(r["origin"])
			raw := text(r["user"])
			if idx.blocked[orig] {
				continue
			}
			canon := idx.canonical(raw)
			if idx.deniedName[raw] || idx.deniedName[canon] || seen[canon] {
				continue
			}
			seen[canon] = true
			cands = append(cands, candidate{canon: canon, raw: raw, name: text(r["name"])})
			users = append(users, raw, canon)
		}
		banned, banErr := s.shadowBannedSet(ctx, users)
		if banErr != nil {
			panic(banErr)
		}
		for _, c := range cands {
			if banned[c.raw] || banned[c.canon] {
				continue
			}
			out = append(out, UserMatch{UserName: c.name, UserID: c.canon})
			if len(out) >= limit {
				break
			}
		}
	})
	return out, err
}

func UserSegments(ctx context.Context, mux *http.ServeMux, userIDs []string) ([]SharedSegment, error) {
	s := serviceFor(mux)
	if s == nil || len(userIDs) == 0 {
		return nil, nil
	}
	args := make([]any, 0, len(userIDs))
	seen := map[string]bool{}
	for _, id := range userIDs {
		if id != "" && !seen[id] {
			seen[id] = true
			args = append(args, id)
		}
	}
	if len(args) == 0 {
		return nil, nil
	}
	return s.queryRemoteSegments(ctx, "user IN ("+marks(len(args))+")", args...)
}

// SyncPeerForTest pulls a peer over an explicit HTTP client in local development/test mode.
func SyncPeerForTest(mux *http.ServeMux, peerURL string, client *http.Client) error {
	s := serviceFor(mux)
	if s == nil {
		return errors.New("federation not registered")
	}
	if client == nil {
		client = http.DefaultClient
	}
	s.locked(func() {
		exec(s.db, "INSERT OR IGNORE INTO peers(url) VALUES(?)", peerURL)
	})
	return attempt(func() {
		s.syncPeer(peerURL, func(server, path string, limit int64, post obj) (any, error) {
			method := http.MethodGet
			var body io.Reader
			if post != nil {
				method = http.MethodPost
				body = bytes.NewReader(jsonBytes(post))
			}
			req, err := http.NewRequestWithContext(s.ctx, method, server+path, body)
			if err != nil {
				return nil, err
			}
			req.Header.Set("Content-Type", "application/json")
			res, err := client.Do(req)
			if err != nil {
				return nil, err
			}
			defer res.Body.Close()
			if res.StatusCode != 200 {
				return nil, peerStatus(res.StatusCode)
			}
			raw, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
			if err != nil {
				return nil, err
			}
			return parse(raw)
		})
	})
}

// BridgeJournal implements a single-writer, outbound-only federation node journal
// for dedicated protocol converters (such as ReBSB -> Federation bridge).
type BridgeJournal struct {
	mu     sync.Mutex
	db     *sql.DB
	url    string
	target string
	pub    string
	key    ed25519.PrivateKey
}

type BridgeBatch struct {
	j        *BridgeJournal
	tx       *sql.Tx
	headSeq  int64
	headID   any
	appended int
}

func OpenBridgeJournal(originURL, targetPeerURL, dir string, allowLocal bool) (*BridgeJournal, error) {
	validOrigin := func(u string) bool {
		return origin(u) || (allowLocal && localOrigin(u))
	}
	if !validOrigin(originURL) {
		return nil, fmt.Errorf("invalid bridge federation origin: %s", originURL)
	}
	if targetPeerURL != "" && (!validOrigin(targetPeerURL) || targetPeerURL == originURL) {
		return nil, fmt.Errorf("invalid bridge federation target peer: %s", targetPeerURL)
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	var j *BridgeJournal
	err := attempt(func() {
		key := loadKey(dir)
		file := neturl.URL{Scheme: "file", Path: must(filepath.Abs(filepath.Join(dir, "journal.sqlite"))), RawQuery: "_txlock=immediate&_busy_timeout=5000"}
		db := must(sql.Open("sqlite3", file.String()))
		db.SetMaxOpenConns(1)
		exec(db, `PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
			CREATE TABLE IF NOT EXISTS events(n INTEGER PRIMARY KEY,origin TEXT,seq INTEGER,id TEXT UNIQUE,user TEXT,kind TEXT,raw TEXT,UNIQUE(origin,seq));
			CREATE INDEX IF NOT EXISTS user_history ON events(user,n);
			CREATE INDEX IF NOT EXISTS object_history ON events(origin,json_extract(raw,'$.body.data.uuid'),seq) WHERE kind IN ('segment','withdraw','port','unport');
			CREATE TABLE IF NOT EXISTS objects(origin TEXT,object TEXT,user TEXT,digest TEXT,seq INTEGER,PRIMARY KEY(origin,object));
			CREATE INDEX IF NOT EXISTS object_event ON objects(origin,seq);
			CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY,v TEXT);`)
		j = &BridgeJournal{
			db:     db,
			url:    originURL,
			target: targetPeerURL,
			pub:    hex.EncodeToString(key.Public().(ed25519.PublicKey)),
			key:    key,
		}
	})
	return j, err
}

func (j *BridgeJournal) Close() error {
	if j == nil || j.db == nil {
		return nil
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.db.Close()
}

func (j *BridgeJournal) PublicKey() string  { return j.pub }
func (j *BridgeJournal) Origin() string     { return j.url }
func (j *BridgeJournal) TargetPeer() string { return j.target }

func (j *BridgeJournal) Head() (int64, any) {
	j.mu.Lock()
	defer j.mu.Unlock()
	h := last(j.db, j.url)
	return number(h["seq"]), h["id"]
}

func (j *BridgeJournal) ActiveObjects(kind string) (map[string]string, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	out := map[string]string{}
	err := attempt(func() {
		p := kind + "/"
		rs := rows(j.db, `SELECT o.object,o.user FROM objects o JOIN events e ON e.origin=o.origin AND e.seq=o.seq
			WHERE o.origin=? AND o.object>? AND o.object<? AND e.kind=? AND (e.kind!='name' OR json_extract(e.raw,'$.body.data.name')!='')`,
			j.url, p, kind+"0", kind)
		for _, r := range rs {
			out[strings.TrimPrefix(text(r["object"]), p)] = text(r["user"])
		}
	})
	return out, err
}

// BeginBatch locks the journal and starts a batch transaction for high-throughput event appending.
func (j *BridgeJournal) BeginBatch() (*BridgeBatch, error) {
	j.mu.Lock()
	tx, err := j.db.Begin()
	if err != nil {
		j.mu.Unlock()
		return nil, err
	}
	var head obj
	if e := attempt(func() { head = last(tx, j.url) }); e != nil {
		_ = tx.Rollback()
		j.mu.Unlock()
		return nil, e
	}
	return &BridgeBatch{j: j, tx: tx, headSeq: number(head["seq"]), headID: head["id"]}, nil
}

func (b *BridgeBatch) Appended() int { return b.appended }

func (b *BridgeBatch) Commit() error {
	if b == nil || b.tx == nil {
		return nil
	}
	err := b.tx.Commit()
	b.tx = nil
	b.j.mu.Unlock()
	return err
}

func (b *BridgeBatch) Rollback() {
	if b == nil || b.tx == nil {
		return
	}
	_ = b.tx.Rollback()
	b.tx = nil
	b.j.mu.Unlock()
}

func (b *BridgeBatch) observe(kind, user string, at int64, d obj) (bool, error) {
	var added bool
	err := attempt(func() {
		if !publicID.MatchString(user) && !(user == "PORT" && (kind == "segment" || kind == "withdraw")) {
			return
		}
		oid := objectID(kind, user, d)
		state := first(b.tx, "SELECT user,digest FROM objects WHERE origin=? AND object=?", b.j.url, oid)
		if state == nil && (kind == "withdraw" || kind == "unport" || (kind == "name" && text(d["name"]) == "")) {
			return
		}
		dig := digest(canonical(d))
		if state != nil && state["user"] == user && state["digest"] == dig {
			return
		}
		if at <= 0 || state != nil {
			at = time.Now().UnixMilli()
		}
		b.headSeq++
		body := obj{
			"format": eventVersion,
			"origin": b.j.url,
			"key":    b.j.pub,
			"seq":    b.headSeq,
			"prev":   b.headID,
			"at":     at,
			"kind":   kind,
			"user":   user,
			"data":   d,
		}
		validate(body)
		ev := obj{"body": body, "sig": sign(b.j.key, "operation", body)}
		raw := canonical(ev)
		id := digest(raw)
		exec(b.tx, "INSERT INTO events(origin,seq,id,user,kind,raw) VALUES(?,?,?,?,?,?)", b.j.url, b.headSeq, id, user, kind, raw)
		exec(b.tx, "INSERT OR REPLACE INTO objects VALUES(?,?,?,?,?)", b.j.url, oid, user, dig, b.headSeq)
		b.headID = id
		b.appended++
		added = true
	})
	return added, err
}

func (b *BridgeBatch) ObserveSegment(user string, at int64, id, vid, c string, start, end float64, category, action string, votes int64) (bool, error) {
	if !uuid.MatchString(id) || !bounded(vid, 128) || !bounded(c, 32) || !bounded(action, 32) || !bounded(category, 64) {
		return false, nil
	}
	return b.observe("segment", user, at, obj{
		"action":   action,
		"category": category,
		"cid":      c,
		"end":      end,
		"start":    start,
		"uuid":     id,
		"video":    vid,
		"votes":    votes,
	})
}

func (b *BridgeBatch) ObserveWithdraw(user string, at int64, id string) (bool, error) {
	if !uuid.MatchString(id) {
		return false, nil
	}
	return b.observe("withdraw", user, at, obj{"uuid": id})
}

func (b *BridgeBatch) ObservePort(user string, at int64, id, bvid, ytid, c string, votes int64) (bool, error) {
	if !uuid.MatchString(id) || !video.MatchString(bvid) || !youtube.MatchString(ytid) || !cid.MatchString(c) {
		return false, nil
	}
	return b.observe("port", user, at, obj{
		"cid":     c,
		"uuid":    id,
		"video":   bvid,
		"votes":   votes,
		"youtube": ytid,
	})
}

func (b *BridgeBatch) ObserveUnport(user string, at int64, id string) (bool, error) {
	if !uuid.MatchString(id) {
		return false, nil
	}
	return b.observe("unport", user, at, obj{"uuid": id})
}

func (b *BridgeBatch) ObserveName(user string, at int64, name string) (bool, error) {
	if !bounded(name, 128) {
		return false, nil
	}
	return b.observe("name", user, at, obj{"name": name})
}

func (j *BridgeJournal) peerList(after string) []string {
	if j.target != "" && j.target > after {
		return []string{j.target}
	}
	return []string{}
}

func (j *BridgeJournal) descriptorLocked() obj {
	head := last(j.db, j.url)
	b := obj{
		"v":          protocolVersion,
		"format":     eventVersion,
		"url":        j.url,
		"key":        j.pub,
		"height":     head["seq"],
		"headId":     head["id"],
		"rev":        int64(0),
		"relay":      false,
		"blocks":     []string{},
		"blocksMore": false,
		"peers":      j.peerList(""),
		"peersMore":  false,
	}
	return obj{"body": b, "sig": sign(j.key, "node", b)}
}

func (j *BridgeJournal) Descriptor() obj {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.descriptorLocked()
}

func (j *BridgeJournal) AnnounceToTarget(ctx context.Context, client *http.Client) error {
	if j.target == "" {
		return nil
	}
	if client == nil {
		client = &http.Client{Timeout: 15 * time.Second}
	}
	desc := j.Descriptor()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, j.target+prefix+"/announce", bytes.NewReader(jsonBytes(desc)))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 8192))
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("announce to %s returned HTTP %d", j.target, res.StatusCode)
	}
	j.mu.Lock()
	set(j.db, "lastAnnounce", time.Now().UTC().Format(time.RFC3339))
	j.mu.Unlock()
	return nil
}

func (j *BridgeJournal) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	err := attempt(func() {
		path := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, prefix), "/")
		q := r.URL.Query()
		method := r.Method
		if method == http.MethodHead {
			method = http.MethodGet
		}
		j.mu.Lock()
		defer j.mu.Unlock()
		switch method + " " + path {
		case "GET /node":
			reply(w, http.StatusOK, j.descriptorLocked())
		case "GET /directory":
			kind, after := q.Get("kind"), q.Get("after")
			check(kind == "peers" || kind == "blocks")
			items := []string{}
			if kind == "peers" {
				items = j.peerList(after)
			}
			body := obj{"url": j.url, "kind": kind, "after": after, "items": items, "more": false, "rev": int64(0)}
			reply(w, http.StatusOK, obj{"body": body, "sig": sign(j.key, "directory", body)})
		case "GET /feed":
			after := cursor(q, "after", 0)
			check(after >= 0)
			u := q.Get("origin")
			if u != "" && u != j.url {
				http.NotFound(w, r)
				return
			}
			events := []any{}
			for _, row := range rows(j.db, "SELECT raw FROM events WHERE origin=? AND seq>? ORDER BY seq LIMIT 96", j.url, after) {
				events = append(events, json.RawMessage(text(row["raw"])))
			}
			reply(w, http.StatusOK, events)
		case "GET /servers":
			items := []obj{{"url": j.url, "local": true, "key": j.pub, "height": last(j.db, j.url)["seq"], "error": nil}}
			if j.target != "" {
				items = append(items, obj{"url": j.target, "key": nullable(setting(j.db, "targetKey")), "height": int64(0), "remoteHeight": nullable(setting(j.db, "targetHeight")), "lastPull": nullable(setting(j.db, "lastAnnounce")), "pulling": false, "error": nil})
			}
			if !q.Has("page") {
				reply(w, http.StatusOK, items)
				return
			}
			p, size := cursor(q, "page", 0), cursor(q, "size", 25)
			check(p > 0 && (size == 10 || size == 25 || size == 50))
			a, b, page := window(int(p), int(size), len(items))
			reply(w, http.StatusOK, obj{"items": items[a:b], "total": len(items), "page": page})
		case "POST /announce":
			e := payload(r).(obj)
			b := e["body"].(obj)
			u := text(b["url"])
			check(number(b["v"]) == 1 && valid(text(b["key"]), "node", b, e["sig"]))
			if j.target == "" || u != j.target {
				fail(w, http.StatusForbidden, "bridge only federates with designated target peer")
				return
			}
			set(j.db, "targetKey", text(b["key"]))
			set(j.db, "targetHeight", strconv.FormatInt(number(b["height"]), 10))
			reply(w, http.StatusOK, obj{"ok": true})
		default:
			http.NotFound(w, r)
		}
	})
	if err != nil {
		if errors.Is(err, invalid) {
			fail(w, http.StatusBadRequest, "invalid federation request")
			return
		}
		fail(w, http.StatusBadRequest, "invalid federation request")
	}
}
