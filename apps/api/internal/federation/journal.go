package federation

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"database/sql"
	"encoding/hex"
	"encoding/pem"
	"errors"
	neturl "net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	_ "github.com/mattn/go-sqlite3"
)

type store interface {
	Query(string, ...any) (*sql.Rows, error)
	Exec(string, ...any) (sql.Result, error)
}
type service struct {
	ctx                 context.Context
	cancel              context.CancelFunc
	workers             sync.WaitGroup
	mu                  sync.Mutex
	db, app             *sql.DB
	pg, local, captured bool
	url, pub, adminKey  string
	key                 ed25519.PrivateKey
	config              obj
	pending             map[string]chan struct{}
	update              updateStatus
	community           communityReader
	readerMu            sync.Mutex
	reader              *sql.DB
	invalidator         func(context.Context, []string, []string)
	reportCache         peerReportCache
}

func rows(db store, q string, args ...any) []obj {
	return collect(must(db.Query(q, args...)))
}
func collect(rs *sql.Rows) []obj {
	defer rs.Close()
	cols := must(rs.Columns())
	out := []obj{}
	for rs.Next() {
		v := make([]any, len(cols))
		ptr := make([]any, len(v))
		for i := range v {
			ptr[i] = &v[i]
		}
		if e := rs.Scan(ptr...); e != nil {
			panic(e)
		}
		m := obj{}
		for i, k := range cols {
			if b, ok := v[i].([]byte); ok {
				v[i] = string(b)
			}
			m[k] = v[i]
		}
		out = append(out, m)
	}
	if e := rs.Err(); e != nil {
		panic(e)
	}
	return out
}
func first(db store, q string, a ...any) obj {
	r := rows(db, q, a...)
	if len(r) > 0 {
		return r[0]
	}
	return nil
}
func exec(db store, q string, a ...any) sql.Result { return must(db.Exec(q, a...)) }
func transaction(db *sql.DB, f func(*sql.Tx)) {
	transact(context.Background(), db, f)
}
func transact(ctx context.Context, db *sql.DB, f func(*sql.Tx)) {
	tx := must(db.BeginTx(ctx, nil))
	defer tx.Rollback()
	f(tx)
	if e := tx.Commit(); e != nil {
		panic(e)
	}
}
func setting(db store, k string) any { return first(db, "SELECT v FROM settings WHERE k=?", k)["v"] }
func set(db store, k string, v any)  { exec(db, "INSERT OR REPLACE INTO settings VALUES(?,?)", k, v) }
func nullable(v any) any {
	if v == "" {
		return nil
	}
	return v
}
func loadKey(dir string) ed25519.PrivateKey {
	path := filepath.Join(dir, "node.pem")
	raw, e := os.ReadFile(path)
	if errors.Is(e, os.ErrNotExist) {
		var key ed25519.PrivateKey
		_, key, e = ed25519.GenerateKey(rand.Reader)
		if e != nil {
			panic(e)
		}
		tmp := must(os.CreateTemp(dir, "node-*.tmp"))
		defer os.Remove(tmp.Name())
		der := must(x509.MarshalPKCS8PrivateKey(key))
		e = pem.Encode(tmp, &pem.Block{Type: "PRIVATE KEY", Bytes: der})
		closeErr := tmp.Close()
		if e != nil {
			panic(e)
		}
		if closeErr != nil {
			panic(closeErr)
		}
		if e = os.Link(tmp.Name(), path); e != nil && !errors.Is(e, os.ErrExist) {
			panic(e)
		}
		raw, e = os.ReadFile(path)
	}
	if e != nil {
		panic(e)
	}
	block, _ := pem.Decode(raw)
	check(block != nil)
	return must(x509.ParsePKCS8PrivateKey(block.Bytes)).(ed25519.PrivateKey)
}
func openService(url, dir string, app *sql.DB, pg bool, config obj) *service {
	local := config["mode"] == "development" && localOrigin(url)
	check(local || origin(url))
	if e := os.MkdirAll(dir, 0700); e != nil {
		panic(e)
	}
	key := loadKey(dir)
	file := neturl.URL{Scheme: "file", Path: must(filepath.Abs(filepath.Join(dir, "journal.sqlite"))), RawQuery: "_txlock=immediate&_busy_timeout=5000"}
	db := must(sql.Open("sqlite3", file.String()))
	ready := false
	defer func() {
		if !ready {
			db.Close()
		}
	}()
	db.SetMaxOpenConns(1)
	exec(db, `PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
 CREATE TABLE IF NOT EXISTS events(n INTEGER PRIMARY KEY,origin TEXT,seq INTEGER,id TEXT UNIQUE,user TEXT,kind TEXT,raw TEXT,UNIQUE(origin,seq));
 CREATE INDEX IF NOT EXISTS user_history ON events(user,n);
 CREATE INDEX IF NOT EXISTS object_history ON events(origin,json_extract(raw,'$.body.data.uuid'),seq) WHERE kind IN ('segment','withdraw','port','unport');
 CREATE TABLE IF NOT EXISTS peers(url TEXT PRIMARY KEY,key TEXT,mode TEXT DEFAULT 'normal',blocks TEXT DEFAULT '[]',rev INTEGER DEFAULT 0,error TEXT);
 CREATE TABLE IF NOT EXISTS derived_links(origin TEXT,key TEXT,user TEXT,native TEXT,seq INTEGER,PRIMARY KEY(origin,key),UNIQUE(origin,user));
 CREATE INDEX IF NOT EXISTS link_native ON derived_links(native,origin);
 CREATE TABLE IF NOT EXISTS objects(origin TEXT,object TEXT,user TEXT,digest TEXT,seq INTEGER,PRIMARY KEY(origin,object));
 CREATE INDEX IF NOT EXISTS object_event ON objects(origin,seq); CREATE INDEX IF NOT EXISTS object_users ON objects(user);
 CREATE TABLE IF NOT EXISTS applied_changes(id TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY,v TEXT);
 CREATE TABLE IF NOT EXISTS nonces(key TEXT,nonce TEXT,expires INTEGER,PRIMARY KEY(key,nonce)); CREATE TABLE IF NOT EXISTS denied(user TEXT,action TEXT,PRIMARY KEY(user,action));
 CREATE TABLE IF NOT EXISTS fed_segments(origin TEXT NOT NULL,uuid TEXT NOT NULL,user TEXT NOT NULL,video TEXT NOT NULL,video_hash TEXT NOT NULL,cid TEXT NOT NULL,start REAL NOT NULL,finish REAL NOT NULL,category TEXT NOT NULL,action TEXT NOT NULL,votes INTEGER NOT NULL,submitted_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,active INTEGER NOT NULL,seq INTEGER NOT NULL,PRIMARY KEY(origin,uuid));
 CREATE INDEX IF NOT EXISTS fed_segments_hash ON fed_segments(video_hash) WHERE active=1;
 CREATE INDEX IF NOT EXISTS fed_segments_video ON fed_segments(video) WHERE active=1;
 CREATE INDEX IF NOT EXISTS fed_segments_uuid ON fed_segments(uuid);
 CREATE INDEX IF NOT EXISTS fed_segments_user ON fed_segments(user) WHERE active=1;
 CREATE TABLE IF NOT EXISTS fed_ports(origin TEXT NOT NULL,uuid TEXT NOT NULL,user TEXT NOT NULL,video TEXT NOT NULL,video_hash TEXT NOT NULL,youtube TEXT NOT NULL,cid TEXT NOT NULL,votes INTEGER NOT NULL,submitted_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,active INTEGER NOT NULL,seq INTEGER NOT NULL,PRIMARY KEY(origin,uuid));
 CREATE INDEX IF NOT EXISTS fed_ports_hash ON fed_ports(video_hash) WHERE active=1;
 CREATE INDEX IF NOT EXISTS fed_ports_video ON fed_ports(video) WHERE active=1;
 CREATE INDEX IF NOT EXISTS fed_ports_uuid ON fed_ports(uuid);
 CREATE INDEX IF NOT EXISTS fed_ports_user ON fed_ports(user) WHERE active=1;
 CREATE TABLE IF NOT EXISTS fed_names(origin TEXT NOT NULL,user TEXT NOT NULL,name TEXT NOT NULL,updated_at INTEGER NOT NULL,seq INTEGER NOT NULL,PRIMARY KEY(origin,user));
 CREATE INDEX IF NOT EXISTS fed_names_user ON fed_names(user);
 CREATE INDEX IF NOT EXISTS fed_names_name ON fed_names(name) WHERE name!='';`)
	initStats(db)
	exec(db, statsReceiverSchema)
	if !local && url != official {
		exec(db, "INSERT OR IGNORE INTO peers(url,mode) VALUES(?,'trusted')", official)
	}
	exec(db, `CREATE TABLE IF NOT EXISTS discovery(url TEXT PRIMARY KEY, source TEXT, verified INTEGER DEFAULT 0, failures INTEGER DEFAULT 0, retry INTEGER DEFAULT 0);`)
	if first(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='candidates'") != nil {
		transaction(db, func(tx *sql.Tx) {
			exec(tx, "INSERT OR IGNORE INTO peers(url) SELECT url FROM candidates WHERE url!=?", url)
			exec(tx, "DELETE FROM candidates")
		})
	}
	if !local {
		exec(db, "UPDATE discovery SET source=NULL WHERE source='seed'")
		for _, seed := range strings.Split(os.Getenv("BSB_FEDERATION_SEEDS"), ",") {
			u := strings.TrimSpace(seed)
			if u != "" && u != url {
				check(origin(u))
				exec(db, "INSERT OR IGNORE INTO peers(url) VALUES(?)", u)
				exec(db, "INSERT INTO discovery(url,source) VALUES(?,'seed') ON CONFLICT(url) DO UPDATE SET source='seed' WHERE source IS NOT 'manual'", u)
			}
		}
	}
	ready = true
	ctx, cancel := context.WithCancel(context.Background())
	file.RawQuery = "mode=ro&_busy_timeout=5000&_query_only=on"
	adminKey := strings.ToLower(strings.TrimSpace(os.Getenv("BSB_FEDERATION_ADMIN_PUBLIC_KEY")))
	if !publicID.MatchString(adminKey) {
		adminKey = ""
	}
	s := &service{ctx: ctx, cancel: cancel, db: db, app: app, pg: pg, local: local, url: url, pub: hex.EncodeToString(key.Public().(ed25519.PublicKey)), key: key, config: config, pending: map[string]chan struct{}{}, adminKey: adminKey, community: communityReader{dsn: file.String(), cache: map[string]originStats{}}}
	s.ensureMaterializedSync(5000)
	return s
}
func peers(db store) []obj {
	return rows(db, `SELECT p.*,d.source,d.retry FROM peers p LEFT JOIN discovery d USING(url) ORDER BY p.url`)
}
func adminPeers(db store) []obj {
	return rows(db, `SELECT p.*,d.source,CAST(h.v AS INTEGER) AS remote,r.v AS relay,
	coalesce((SELECT max(seq) FROM events WHERE origin=p.url),0) AS height FROM peers p
	LEFT JOIN discovery d USING(url) LEFT JOIN settings h ON h.k='remoteHeight:'||p.url
	LEFT JOIN settings r ON r.k='relay:'||p.url ORDER BY p.url`)
}
func (s *service) blocked(db store) map[string]bool {
	out := map[string]bool{}
	for _, p := range rows(db, `SELECT url,mode,key,blocks FROM peers WHERE mode IN ('trusted','blocked')`) {
		u := text(p["url"])
		if p["mode"] == "blocked" {
			out[u] = true
		}
		if p["mode"] == "trusted" && p["key"] != nil {
			for _, v := range decode([]byte(text(p["blocks"]))).([]any) {
				out[text(v)] = true
			}
		}
	}
	delete(out, s.url)
	return out
}
func (s *service) discover(db store, u string) bool {
	check(origin(u))
	return u != s.url && must(exec(db, "INSERT OR IGNORE INTO peers(url) VALUES(?)", u).RowsAffected()) > 0
}
func last(db store, u string) obj {
	v := first(db, "SELECT seq,id FROM events WHERE origin=? ORDER BY seq DESC LIMIT 1", u)
	if v == nil {
		return obj{"seq": int64(0), "id": nil}
	}
	return v
}
func (s *service) policyRevision() int64 {
	rev, _ := strconv.ParseInt(text(setting(s.db, "policyRev")), 10, 64)
	return rev
}
func (s *service) descriptor() obj {
	head := last(s.db, s.url)
	b := obj{"v": protocolVersion, "format": eventVersion, "url": s.url, "key": s.pub, "height": head["seq"], "headId": head["id"], "rev": s.policyRevision(), "relay": true}
	b["segmentStats"] = statsDescriptor(s.db)
	for _, kind := range []string{"blocks", "peers"} {
		page := s.directory(kind, "")
		b[kind], b[kind+"More"] = page["items"], page["more"]
	}
	return obj{"body": b, "sig": sign(s.key, "node", b)}
}
func objectID(kind, user string, d obj) string {
	switch kind {
	case "name":
		return "name/" + user
	case "port", "unport":
		return "port/" + text(d["uuid"])
	}
	return "segment/" + text(d["uuid"])
}
func insert(db store, e obj) string {
	return insertEvent(db, e, true)
}
func insertEvent(db store, e obj, materialize bool) string {
	b := e["body"].(obj)
	validate(b)
	raw := canonical(e)
	id := digest(raw)
	u, seq, k, user, d := b["origin"], b["seq"], text(b["kind"]), text(b["user"]), b["data"].(obj)
	exec(db, "INSERT INTO events(origin,seq,id,user,kind,raw) VALUES(?,?,?,?,?,?)", u, seq, id, user, k, raw)
	switch k {
	case "derived":
		exec(db, "INSERT INTO derived_links VALUES(?,?,?,?,?)", u, d["key"], user, account(text(d["key"])), seq)
	case "link":
	default:
		exec(db, "INSERT OR REPLACE INTO objects VALUES(?,?,?,?,?)", u, objectID(k, user, d), user, digest(canonical(d)), seq)
		if materialize {
			projectObject(db, b)
		}
	}
	return id
}
func projectObject(db store, b obj) {
	u, seq, k, user, d := text(b["origin"]), number(b["seq"]), text(b["kind"]), text(b["user"]), b["data"].(obj)
	var at int64
	if b["at"] != nil {
		at = number(b["at"])
	}
	switch k {
	case "segment":
		exec(db, `DELETE FROM stats_in WHERE origin=? AND uuid=? AND segment<?`, u, d["uuid"], seq)
		vid := text(d["video"])
		start, _ := d["start"].(float64)
		end, _ := d["end"].(float64)
		exec(db, `INSERT INTO fed_segments(origin,uuid,user,video,video_hash,cid,start,finish,category,action,votes,submitted_at,updated_at,active,seq)
			VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)
			ON CONFLICT(origin,uuid) DO UPDATE SET
			user=excluded.user,video=excluded.video,video_hash=excluded.video_hash,cid=excluded.cid,
			start=excluded.start,finish=excluded.finish,category=excluded.category,action=excluded.action,votes=excluded.votes,
			submitted_at=CASE WHEN fed_segments.submitted_at>0 AND (excluded.submitted_at<=0 OR fed_segments.submitted_at<excluded.submitted_at) THEN fed_segments.submitted_at ELSE excluded.submitted_at END,
			updated_at=excluded.updated_at,active=1,seq=excluded.seq WHERE excluded.seq>=fed_segments.seq`,
			u, text(d["uuid"]), user, vid, digest(vid), text(d["cid"]), start, end, text(d["category"]), text(d["action"]), number(d["votes"]), at, at, seq)
	case "withdraw":
		exec(db, `DELETE FROM stats_in WHERE origin=? AND uuid=? AND segment<=?`, u, d["uuid"], seq)
		exec(db, `INSERT INTO fed_segments(origin,uuid,user,video,video_hash,cid,start,finish,category,action,votes,submitted_at,updated_at,active,seq)
			VALUES(?,?,?,'','','',0,0,'','',0,?,?,0,?)
			ON CONFLICT(origin,uuid) DO UPDATE SET active=0,updated_at=excluded.updated_at,seq=excluded.seq WHERE excluded.seq>=fed_segments.seq`,
			u, text(d["uuid"]), user, at, at, seq)
	case "port":
		vid := text(d["video"])
		exec(db, `INSERT INTO fed_ports(origin,uuid,user,video,video_hash,youtube,cid,votes,submitted_at,updated_at,active,seq)
			VALUES(?,?,?,?,?,?,?,?,?,?,1,?)
			ON CONFLICT(origin,uuid) DO UPDATE SET
			user=excluded.user,video=excluded.video,video_hash=excluded.video_hash,youtube=excluded.youtube,cid=excluded.cid,votes=excluded.votes,
			submitted_at=CASE WHEN fed_ports.submitted_at>0 AND (excluded.submitted_at<=0 OR fed_ports.submitted_at<excluded.submitted_at) THEN fed_ports.submitted_at ELSE excluded.submitted_at END,
			updated_at=excluded.updated_at,active=1,seq=excluded.seq WHERE excluded.seq>=fed_ports.seq`,
			u, text(d["uuid"]), user, vid, digest(vid), text(d["youtube"]), text(d["cid"]), number(d["votes"]), at, at, seq)
	case "unport":
		exec(db, `INSERT INTO fed_ports(origin,uuid,user,video,video_hash,youtube,cid,votes,submitted_at,updated_at,active,seq)
			VALUES(?,?,?,'','','','',0,?,?,0,?)
			ON CONFLICT(origin,uuid) DO UPDATE SET active=0,updated_at=excluded.updated_at,seq=excluded.seq WHERE excluded.seq>=fed_ports.seq`,
			u, text(d["uuid"]), user, at, at, seq)
	case "name":
		exec(db, `INSERT INTO fed_names(origin,user,name,updated_at,seq) VALUES(?,?,?,?,?)
			ON CONFLICT(origin,user) DO UPDATE SET name=excluded.name,updated_at=excluded.updated_at,seq=excluded.seq WHERE excluded.seq>=fed_names.seq`,
			u, user, text(d["name"]), at, seq)
	}
}
func (s *service) appendAt(db store, k, user string, at int64, d obj) {
	if k == "withdraw" || k == "segment" {
		exec(db, `DELETE FROM stats_out WHERE uuid=?`, d["uuid"])
	}
	l := last(db, s.url)
	if at <= 0 {
		at = time.Now().UnixMilli()
	}
	b := obj{"format": eventVersion, "origin": s.url, "key": s.pub, "seq": number(l["seq"]) + 1, "prev": l["id"], "at": at, "kind": k, "user": user, "data": d}
	insertEvent(db, obj{"body": b, "sig": sign(s.key, "operation", b)}, false)
}
func (s *service) append(db store, k, user string, d obj) {
	s.appendAt(db, k, user, time.Now().UnixMilli(), d)
}
func (s *service) observe(db store, k, user string, d obj) {
	state := first(db, "SELECT user,digest FROM objects WHERE origin=? AND object=?", s.url, objectID(k, user, d))
	if state == nil && (k == "withdraw" || k == "unport") || state["user"] == user && state["digest"] == digest(canonical(d)) {
		return
	}
	s.append(db, k, user, d)
}
func (s *service) binding(key string) string {
	blocked := s.blocked(s.db)
	var bound string
	for _, r := range rows(s.db, "SELECT d.origin,d.user,p.mode FROM derived_links d LEFT JOIN peers p ON p.url=d.origin WHERE d.key=? ORDER BY d.origin=? DESC", key, s.url) {
		u := text(r["origin"])
		if u == s.url {
			return text(r["user"])
		}
		if r["mode"] == "trusted" && !blocked[u] {
			user := text(r["user"])
			check(bound == "" || bound == user)
			bound = user
		}
	}
	if bound != "" {
		return bound
	}
	return account(key)
}
func marks(n int) string { return strings.TrimSuffix(strings.Repeat("?,", n), ",") }
