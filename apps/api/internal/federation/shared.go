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
	Views       *int64
	Duration    float64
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

func LocalOrigin(mux *http.ServeMux) string {
	if s := serviceFor(mux); s != nil {
		return s.url
	}
	return ""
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

func (s *service) purgeLocalMaterialized() {
	transaction(s.db, func(tx *sql.Tx) {
		exec(tx, "DELETE FROM fed_segments WHERE origin=?", s.url)
		exec(tx, "DELETE FROM fed_ports WHERE origin=?", s.url)
		exec(tx, "DELETE FROM fed_names WHERE origin=?", s.url)
		set(tx, "materializedVersion", "2")
	})
}

func (s *service) ensureMaterializedSync(maxImmediate int64) {
	ver := text(setting(s.db, "materializedVersion"))
	if ver == "2" {
		return
	}
	if ver == "1" {
		s.purgeLocalMaterialized()
		return
	}
	total := number(first(s.db, "SELECT COUNT(*) AS n FROM events WHERE origin!=?", s.url)["n"])
	if total == 0 {
		s.purgeLocalMaterialized()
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
		ver := text(setting(s.db, "materializedVersion"))
		if ver == "2" {
			done = true
			return
		}
		if ver == "1" {
			s.purgeLocalMaterialized()
			done = true
			return
		}
		cursor, _ := strconv.ParseInt(text(setting(s.db, "materializedCursor")), 10, 64)
		batch := rows(s.db, "SELECT n,raw FROM events WHERE origin!=? AND n>? ORDER BY n LIMIT ?", s.url, cursor, limit)
		transaction(s.db, func(tx *sql.Tx) {
			if cursor == 0 {
				exec(tx, "DELETE FROM fed_segments WHERE origin=?", s.url)
				exec(tx, "DELETE FROM fed_ports WHERE origin=?", s.url)
				exec(tx, "DELETE FROM fed_names WHERE origin=?", s.url)
			}
			var lastN int64 = cursor
			for _, r := range batch {
				lastN = number(r["n"])
				e, ok := decode([]byte(text(r["raw"]))).(obj)
				if !ok {
					continue
				}
				b, ok := e["body"].(obj)
				if !ok || text(b["origin"]) == s.url {
					continue
				}
				k := text(b["kind"])
				if k != "derived" && k != "link" {
					projectObject(tx, b)
				}
			}
			set(tx, "materializedCursor", strconv.FormatInt(lastN, 10))
			if len(batch) < limit {
				set(tx, "materializedVersion", "2")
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
		q := `SELECT f.*,st.views,st.duration FROM (SELECT * FROM fed_segments
			WHERE active=1 AND votes>-2 AND origin!=? AND (` + where + `)) f
			LEFT JOIN stats_cursor c ON c.origin=f.origin AND c.active=1
			LEFT JOIN stats_in st ON st.origin=f.origin AND st.epoch=c.epoch AND st.uuid=f.uuid AND st.segment=f.seq`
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
			if views, ok := r["views"].(int64); ok {
				seg.Views = &views
			}
			seg.Duration, _ = r["duration"].(float64)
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
	if limit <= 0 {
		return nil, nil
	}
	return searchUsers(ctx, mux, name, exact, limit)
}

// BrowserAccounts needs every exact match to paginate after cross-node deduplication.
func BrowserAccounts(ctx context.Context, mux *http.ServeMux, name string) ([]UserMatch, error) {
	return searchUsers(ctx, mux, name, true, -1)
}

func searchUsers(ctx context.Context, mux *http.ServeMux, name string, exact bool, limit int) ([]UserMatch, error) {
	s := serviceFor(mux)
	if s == nil || name == "" {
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
			if limit > 0 && len(out) >= limit {
				break
			}
		}
	})
	return out, err
}

func userArgs(userIDs []string) []any {
	args := make([]any, 0, len(userIDs))
	seen := map[string]bool{}
	for _, id := range userIDs {
		if id != "" && !seen[id] {
			seen[id] = true
			args = append(args, id)
		}
	}
	return args
}

func UserSegments(ctx context.Context, mux *http.ServeMux, userIDs []string) ([]SharedSegment, error) {
	s := serviceFor(mux)
	args := userArgs(userIDs)
	if s == nil || len(args) == 0 {
		return nil, nil
	}
	return s.queryRemoteSegments(ctx, "user IN ("+marks(len(args))+")", args...)
}

// JournalUserPorts and JournalUserSegments read only public records already
// materialized in this node's journal. Even a hidden local row wins over a copy.
func JournalUserPorts(ctx context.Context, mux *http.ServeMux, user string) ([]SharedPort, error) {
	s := serviceFor(mux)
	if s == nil || user == "" {
		return nil, nil
	}
	_, ids := EquivalentUsers(ctx, mux, user)
	args := userArgs(ids)
	list, err := s.queryRemotePorts(ctx, "user IN ("+marks(len(args))+")", args...)
	if err != nil {
		return nil, err
	}
	return withoutLocal(ctx, s, "portVideo", list, func(p SharedPort) string { return p.UUID })
}

func JournalUserSegments(ctx context.Context, mux *http.ServeMux, user string) ([]SharedSegment, error) {
	s := serviceFor(mux)
	if s == nil || user == "" {
		return nil, nil
	}
	_, ids := EquivalentUsers(ctx, mux, user)
	list, err := UserSegments(ctx, mux, ids)
	if err != nil {
		return nil, err
	}
	return withoutLocal(ctx, s, "sponsorTimes", list, func(p SharedSegment) string { return p.UUID })
}

func withoutLocal[T any](ctx context.Context, s *service, table string, list []T, uuid func(T) string) ([]T, error) {
	ids := make([]string, len(list))
	for i, row := range list {
		ids[i] = uuid(row)
	}
	present, err := s.existingLocalTableUUIDs(ctx, table, ids)
	if err != nil {
		return nil, err
	}
	return slices.DeleteFunc(list, func(row T) bool { return present[uuid(row)] }), nil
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

// BridgeJournal implements a single-DB transient staging federation spool
// for outbound-only protocol converters (such as ReBSB -> Federation bridge).
// Signed events are held only until the designated target peer confirms sync via
// GET /api/federation/replica, after which staged event rows are immediately deleted.
type BridgeJournal struct {
	mu           sync.Mutex
	db           *sql.DB
	url          string
	target       string
	pub          string
	key          ed25519.PrivateKey
	onFeedServed func()
}

type BridgeSpoolStats struct {
	HeadSeq        int64
	HeadID         any
	AckedSeq       int64
	StagedEvents   int64
	EmittedObjects int64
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
		file := neturl.URL{Scheme: "file", Path: must(filepath.Abs(filepath.Join(dir, "spool.sqlite"))), RawQuery: "_txlock=immediate&_busy_timeout=5000"}
		db := must(sql.Open("sqlite3", file.String()))
		db.SetMaxOpenConns(1)
		exec(db, `PRAGMA busy_timeout=5000;
			PRAGMA auto_vacuum=INCREMENTAL;
			PRAGMA journal_mode=WAL;
			CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY,v TEXT);
			CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY,id TEXT NOT NULL,raw TEXT NOT NULL);
			CREATE TABLE IF NOT EXISTS emitted(object TEXT PRIMARY KEY,user TEXT NOT NULL,digest TEXT NOT NULL);
			CREATE INDEX IF NOT EXISTS emitted_user ON emitted(user);
			CREATE TABLE IF NOT EXISTS shadow_banned(user TEXT PRIMARY KEY);`)
		initStats(db)
		// Backfill headSeq/headId settings if recovering from an uncommitted setting state.
		if setting(db, "headSeq") == nil {
			if r := first(db, "SELECT seq,id FROM events ORDER BY seq DESC LIMIT 1"); r != nil {
				set(db, "headSeq", strconv.FormatInt(number(r["seq"]), 10))
				set(db, "headId", text(r["id"]))
			} else {
				set(db, "headSeq", "0")
				set(db, "headId", "")
			}
		}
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

func (j *BridgeJournal) SetFeedHook(fn func()) {
	j.mu.Lock()
	j.onFeedServed = fn
	j.mu.Unlock()
}

func (j *BridgeJournal) headLocked(q store) (int64, any) {
	seq, _ := strconv.ParseInt(text(setting(q, "headSeq")), 10, 64)
	id := text(setting(q, "headId"))
	if seq <= 0 || id == "" {
		return 0, nil
	}
	return seq, id
}

func (j *BridgeJournal) ackedLocked(q store) int64 {
	ack, _ := strconv.ParseInt(text(setting(q, "ackedSeq")), 10, 64)
	return ack
}

func (j *BridgeJournal) Head() (int64, any) {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.headLocked(j.db)
}

func (j *BridgeJournal) Stats() BridgeSpoolStats {
	j.mu.Lock()
	defer j.mu.Unlock()
	seq, id := j.headLocked(j.db)
	ack := j.ackedLocked(j.db)
	staged := number(first(j.db, "SELECT COUNT(*) AS n FROM events")["n"])
	emitted := number(first(j.db, "SELECT COUNT(*) AS n FROM emitted")["n"])
	return BridgeSpoolStats{
		HeadSeq:        seq,
		HeadID:         id,
		AckedSeq:       ack,
		StagedEvents:   staged,
		EmittedObjects: emitted,
	}
}

func (j *BridgeJournal) GetSetting(key string) string {
	j.mu.Lock()
	defer j.mu.Unlock()
	return text(setting(j.db, key))
}

func (j *BridgeJournal) SetSetting(key, val string) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	return attempt(func() { set(j.db, key, val) })
}

func (j *BridgeJournal) ShadowBanned() (map[string]bool, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	out := map[string]bool{}
	err := attempt(func() {
		for _, r := range rows(j.db, "SELECT user FROM shadow_banned") {
			out[text(r["user"])] = true
		}
	})
	return out, err
}

func (j *BridgeJournal) ActiveObjects(kind string) (map[string]string, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	out := map[string]string{}
	err := attempt(func() {
		p := kind + "/"
		for _, r := range rows(j.db, "SELECT object,user FROM emitted WHERE object>? AND object<?", p, kind+"0") {
			out[strings.TrimPrefix(text(r["object"]), p)] = text(r["user"])
		}
	})
	return out, err
}

// BeginBatch locks the spool and starts a single atomic batch transaction.
func (j *BridgeJournal) BeginBatch() (*BridgeBatch, error) {
	j.mu.Lock()
	tx, err := j.db.Begin()
	if err != nil {
		j.mu.Unlock()
		return nil, err
	}
	var seq int64
	var id any
	if e := attempt(func() { seq, id = j.headLocked(tx) }); e != nil {
		_ = tx.Rollback()
		j.mu.Unlock()
		return nil, e
	}
	return &BridgeBatch{j: j, tx: tx, headSeq: seq, headID: id}, nil
}

func (b *BridgeBatch) Appended() int { return b.appended }

func (b *BridgeBatch) SetSetting(key, val string) error {
	return attempt(func() { set(b.tx, key, val) })
}

func (b *BridgeBatch) LookupOwner(kind, id string) string {
	var owner string
	_ = attempt(func() {
		owner = text(first(b.tx, "SELECT user FROM emitted WHERE object=?", kind+"/"+id)["user"])
	})
	return owner
}

func (b *BridgeBatch) ReplaceShadowBanned(banned map[string]bool) error {
	return attempt(func() {
		exec(b.tx, "DELETE FROM shadow_banned")
		for u := range banned {
			if u != "" {
				exec(b.tx, "INSERT OR IGNORE INTO shadow_banned(user) VALUES(?)", u)
			}
		}
	})
}

func (b *BridgeBatch) SetShadowBanned(user string, isBanned bool, at int64) error {
	if user == "" {
		return nil
	}
	if !isBanned {
		return attempt(func() { exec(b.tx, "DELETE FROM shadow_banned WHERE user=?", user) })
	}
	var owned []obj
	if err := attempt(func() {
		exec(b.tx, "INSERT OR IGNORE INTO shadow_banned(user) VALUES(?)", user)
		owned = rows(b.tx, "SELECT object FROM emitted WHERE user=?", user)
	}); err != nil {
		return err
	}
	for _, r := range owned {
		oid := text(r["object"])
		switch {
		case strings.HasPrefix(oid, "segment/"):
			if _, err := b.ObserveWithdraw(user, at, strings.TrimPrefix(oid, "segment/")); err != nil {
				return err
			}
		case strings.HasPrefix(oid, "port/"):
			if _, err := b.ObserveUnport(user, at, strings.TrimPrefix(oid, "port/")); err != nil {
				return err
			}
		case strings.HasPrefix(oid, "name/"):
			if _, err := b.ObserveName(user, at, ""); err != nil {
				return err
			}
		}
	}
	return nil
}

func (b *BridgeBatch) Commit() error {
	if b == nil || b.tx == nil {
		return nil
	}
	if b.appended > 0 {
		if err := attempt(func() {
			set(b.tx, "headSeq", strconv.FormatInt(b.headSeq, 10))
			set(b.tx, "headId", text(b.headID))
		}); err != nil {
			_ = b.tx.Rollback()
			b.tx = nil
			b.j.mu.Unlock()
			return err
		}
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
		removing := kind == "withdraw" || kind == "unport" || (kind == "name" && text(d["name"]) == "")
		state := first(b.tx, "SELECT user,digest FROM emitted WHERE object=?", oid)
		if removing && state == nil {
			return
		}
		dig := ""
		if !removing {
			dig = digest(canonical(d))
			if state != nil && state["user"] == user && state["digest"] == dig {
				return
			}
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
		exec(b.tx, "INSERT INTO events(seq,id,raw) VALUES(?,?,?)", b.headSeq, id, raw)
		if removing {
			exec(b.tx, "DELETE FROM emitted WHERE object=?", oid)
			if kind == "withdraw" {
				exec(b.tx, "DELETE FROM stats_out WHERE uuid=?", d["uuid"])
			}
		} else {
			exec(b.tx, "INSERT OR REPLACE INTO emitted(object,user,digest) VALUES(?,?,?)", oid, user, dig)
			if kind == "segment" {
				exec(b.tx, "DELETE FROM stats_out WHERE uuid=?", d["uuid"])
			}
		}
		b.headID = id
		b.appended++
		added = true
	})
	return added, err
}

func validSegmentFields(id, vid, c, category, action string) bool {
	return uuid.MatchString(id) && bounded(vid, 128) && bounded(c, 32) && bounded(action, 32) && bounded(category, 64)
}

func (b *BridgeBatch) ObserveSegment(user string, at int64, id, vid, c string, start, end float64, category, action string, votes int64) (bool, error) {
	if !validSegmentFields(id, vid, c, category, action) {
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
	headSeq, headID := j.headLocked(j.db)
	b := obj{
		"v":            protocolVersion,
		"format":       eventVersion,
		"url":          j.url,
		"key":          j.pub,
		"height":       headSeq,
		"headId":       headID,
		"rev":          int64(0),
		"relay":        false,
		"segmentStats": statsDescriptor(j.db),
		"blocks":       []string{},
		"blocksMore":   false,
		"peers":        j.peerList(""),
		"peersMore":    false,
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

// PruneSynced queries the designated target peer's signed /api/federation/replica receipt
// for this bridge's origin and deletes all locally staged events already durable on the target.
func (j *BridgeJournal) PruneSynced(ctx context.Context, client *http.Client) (int64, int64, error) {
	if j.target == "" {
		return 0, 0, nil
	}
	j.mu.Lock()
	headSeq, _ := j.headLocked(j.db)
	ackedSeq := j.ackedLocked(j.db)
	targetKey := text(setting(j.db, "targetKey"))
	j.mu.Unlock()
	if headSeq == 0 || ackedSeq >= headSeq {
		return ackedSeq, 0, nil
	}
	if client == nil {
		client = &http.Client{Timeout: 15 * time.Second}
	}
	getSigned := func(reqURL string) (obj, string, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, reqURL, nil)
		if err != nil {
			return nil, "", err
		}
		res, err := client.Do(req)
		if err != nil {
			return nil, "", err
		}
		defer res.Body.Close()
		raw, err := io.ReadAll(io.LimitReader(res.Body, 65536))
		if err != nil {
			return nil, "", err
		}
		if res.StatusCode != http.StatusOK {
			return nil, "", fmt.Errorf("HTTP %d", res.StatusCode)
		}
		var env obj
		if err := attempt(func() { env = decode(raw).(obj) }); err != nil {
			return nil, "", err
		}
		body, _ := env["body"].(obj)
		if body == nil {
			return nil, "", errors.New("missing signed body")
		}
		return body, text(env["sig"]), nil
	}

	if targetKey == "" {
		nodeBody, nodeSig, err := getSigned(j.target + prefix + "/node")
		if err != nil {
			return ackedSeq, 0, fmt.Errorf("fetch target node key: %w", err)
		}
		k := text(nodeBody["key"])
		if text(nodeBody["url"]) != j.target || !valid(k, "node", nodeBody, nodeSig) {
			return ackedSeq, 0, errors.New("invalid target node signature")
		}
		targetKey = k
		j.mu.Lock()
		if cur := text(setting(j.db, "targetKey")); cur == "" {
			set(j.db, "targetKey", targetKey)
		} else {
			targetKey = cur
		}
		j.mu.Unlock()
	}

	repBody, repSig, err := getSigned(j.target + prefix + "/replica?origin=" + neturl.QueryEscape(j.url))
	if err != nil {
		return ackedSeq, 0, fmt.Errorf("fetch target replica receipt: %w", err)
	}
	if !valid(targetKey, "replica", repBody, repSig) {
		return ackedSeq, 0, errors.New("invalid target replica signature")
	}
	if text(repBody["url"]) != j.target || text(repBody["origin"]) != j.url {
		return ackedSeq, 0, errors.New("mismatched target replica origin")
	}
	var remoteHeight int64
	if err := attempt(func() { remoteHeight = number(repBody["height"]) }); err != nil {
		return ackedSeq, 0, err
	}
	if remoteHeight <= 0 {
		return ackedSeq, 0, nil
	}
	if text(repBody["key"]) != j.pub {
		return ackedSeq, 0, errors.New("mismatched replica signer key")
	}
	remoteHeadID := text(repBody["headId"])

	var pruned int64
	var newAck int64
	var fullyDrained bool
	j.mu.Lock()
	err = attempt(func() {
		curHeadSeq, curHeadID := j.headLocked(j.db)
		curAck := j.ackedLocked(j.db)
		newAck = curAck
		if remoteHeight <= curAck || remoteHeight > curHeadSeq {
			return
		}
		// Verify chain head ID matches our emitted event at remoteHeight before pruning.
		matched := false
		if remoteHeight == curHeadSeq && text(curHeadID) == remoteHeadID {
			matched = true
		} else if row := first(j.db, "SELECT id FROM events WHERE seq=?", remoteHeight); row != nil && text(row["id"]) == remoteHeadID {
			matched = true
		}
		if !matched {
			panic(errors.New("target replica headId does not match local chain"))
		}
		transaction(j.db, func(tx *sql.Tx) {
			res := exec(tx, "DELETE FROM events WHERE seq<=?", remoteHeight)
			pruned, _ = res.RowsAffected()
			set(tx, "ackedSeq", strconv.FormatInt(remoteHeight, 10))
		})
		newAck = remoteHeight
		fullyDrained = remoteHeight == curHeadSeq
		exec(j.db, "PRAGMA incremental_vacuum;")
		if fullyDrained {
			_, _ = j.db.Exec("PRAGMA wal_checkpoint(TRUNCATE);")
		}
	})
	j.mu.Unlock()
	return newAck, pruned, err
}

func (j *BridgeJournal) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	var notifyFeed func()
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
		case "GET /segmentStats":
			height, head := j.headLocked(j.db)
			reply(w, http.StatusOK, statsPage(j.db, j.url, j.key, height, head, q))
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
			if after < j.ackedLocked(j.db) {
				fail(w, http.StatusGone, "events already synced to target and pruned")
				return
			}
			events := []any{}
			for _, row := range rows(j.db, "SELECT raw FROM events WHERE seq>? ORDER BY seq LIMIT 96", after) {
				events = append(events, json.RawMessage(text(row["raw"])))
			}
			reply(w, http.StatusOK, events)
			if len(events) > 0 && j.onFeedServed != nil {
				notifyFeed = j.onFeedServed
			}
		case "GET /servers":
			headSeq, _ := j.headLocked(j.db)
			items := []obj{{"url": j.url, "local": true, "key": j.pub, "height": headSeq, "error": nil}}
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
			if cur := text(setting(j.db, "targetKey")); cur == "" || cur == text(b["key"]) {
				set(j.db, "targetKey", text(b["key"]))
			}
			set(j.db, "targetHeight", strconv.FormatInt(number(b["height"]), 10))
			reply(w, http.StatusOK, obj{"ok": true})
		default:
			http.NotFound(w, r)
		}
	})
	if notifyFeed != nil {
		notifyFeed()
	}
	if err != nil {
		fail(w, http.StatusBadRequest, "invalid federation request")
	}
}
