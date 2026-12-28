package federation

import (
	"bytes"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"bsb/goapi/internal/identity"
	_ "github.com/lib/pq"
)

func fixture(t *testing.T, u string) *service {
	t.Helper()
	app := must(sql.Open("sqlite3", ":memory:"))
	app.SetMaxOpenConns(1)
	exec(app, `CREATE TABLE shadowBannedUsers(userID TEXT);CREATE TABLE userNames(userID TEXT,userName TEXT);CREATE TABLE sponsorTimes(UUID TEXT,userID TEXT,videoID TEXT,cid TEXT,startTime REAL,endTime REAL,category TEXT,actionType TEXT,votes INTEGER,hidden INTEGER,shadowHidden INTEGER);CREATE TABLE portVideo(UUID TEXT,userID TEXT,bvID TEXT,ytbID TEXT,cid TEXT,votes INTEGER,hidden INTEGER);`)
	exec(app, `ALTER TABLE sponsorTimes ADD COLUMN views INTEGER; ALTER TABLE sponsorTimes ADD COLUMN videoDuration REAL`)
	s := openService(u, t.TempDir(), app, false, obj{"mode": "development"})
	t.Cleanup(func() { s.cancel(); s.closeReader(); s.db.Close(); app.Close() })
	return s
}
func request(h http.Handler, method, path string, b obj, headers map[string]string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, bytes.NewReader(jsonBytes(b)))
	r.Header.Set("Content-Type", "application/json")
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func TestJournalReportPagination(t *testing.T) {
	s := fixture(t, "https://local.example")
	t.Cleanup(s.closeReader)
	const peer = "https://remote.example"
	exec(s.app, `INSERT INTO sponsorTimes(UUID,hidden) VALUES('item26',1)`)
	for i := 0; i < 27; i++ {
		exec(s.db, `INSERT INTO fed_segments VALUES (?,?,'user','av1','','',1,2,'intro','skip',?,?,?,1,?)`, peer, fmt.Sprintf("item%02d", i), i, 100+i, 100+i, i+1)
	}
	for path, want := range map[string]string{
		"/browser/?page=2": "item00", "/browser/?sort=timesubmitted&page=2": "item25",
		"/video/av1/?votes_min=25": "item25", "/userid/user/?votes_max=0": "item00",
		"/uuid/item01/?sort=votes&page=2": "item25",
	} {
		d, ok := s.fallbackJournalReport(t.Context(), peer, must(url.Parse(path)))
		if !ok {
			t.Fatal(path)
		}
		rows := d["records"].([]obj)
		if len(rows) != 1 || rows[0]["uuid"] != want || rows[0]["views"] != nil || rows[0]["duration"] != nil {
			t.Fatal(path, d)
		}
		if d["kind"] == "video" && d["submissions"] != 26 {
			t.Fatal(d)
		}
	}
}
func operatorProof(s *service, origin, method, path string, body obj) map[string]string {
	if body == nil {
		body = obj{}
	}
	d := obj{"origin": origin, "method": method, "path": path, "body": body, "key": s.pub, "nonce": rand.Text(), "time": time.Now().UnixMilli()}
	d["sig"] = sign(s.key, "request", d)
	return map[string]string{"X-BSB-Auth": base64.RawURLEncoding.EncodeToString(jsonBytes(d))}
}

func adminRequest(s *service, method, path string, body obj) *httptest.ResponseRecorder {
	if body == nil {
		body = obj{}
	}
	return request(s, method, path, body, operatorProof(s, s.url, method, path, body))
}

func TestAdminKey(t *testing.T) {
	operator := fixture(t, "https://operator.example")
	t.Setenv("BSB_FEDERATION_ADMIN_PUBLIC_KEY", strings.ToUpper(operator.pub))
	s := fixture(t, "https://node.example")
	path := prefix + "/admin?filter=all"
	get := func(h map[string]string) int {
		r := httptest.NewRequest("GET", path, nil)
		for k, v := range h {
			r.Header.Set(k, v)
		}
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		return w.Code
	}
	for _, h := range []map[string]string{
		{"Authorization": "Bearer operator"}, {"X-BSB-Auth": "malformed"},
		operatorProof(s, s.url, "GET", path, nil), operatorProof(operator, operator.url, "GET", path, nil),
		operatorProof(operator, s.url, "POST", path, nil), operatorProof(operator, s.url, "GET", path+"x", nil),
	} {
		if get(h) != 403 {
			t.Fatal("accepted invalid administrator credentials")
		}
	}
	proof := operatorProof(operator, s.url, "GET", path, nil)
	if get(proof) != 200 || get(proof) != 403 {
		t.Fatal("expected one successful login and replay rejection")
	}
	write := prefix + "/admin/peers"
	body := obj{"url": "https://peer.example", "mode": "normal"}
	h := operatorProof(operator, s.url, "POST", write, body)
	body["mode"] = "trusted"
	if request(s, "POST", write, body, h).Code != 403 || first(s.db, "SELECT url FROM peers WHERE url=?", body["url"]) != nil {
		t.Fatal("tampered policy accepted")
	}
	for _, bad := range []string{"", "bad-key"} {
		t.Setenv("BSB_FEDERATION_ADMIN_PUBLIC_KEY", bad)
		s = fixture(t, "https://node.example")
		if get(operatorProof(operator, s.url, "GET", path, nil)) != 403 {
			t.Fatal("invalid configuration enabled admin")
		}
	}
}

func TestAuthAndPermissions(t *testing.T) {
	s := fixture(t, "http://localhost:9000")
	s.adminKey = s.pub
	secret := "legacy federation fixture credential"
	const key = "591048a48f443cebe1f90bf796d5ab1dadf8bb70e7c224ef3cbef5579c91ff13"
	const user = "80afd968bba34895ebe6d9adf0178567f8091dfc40b9a2b77d1fd041425f14e6"
	for i := 0; i < 2; i++ {
		w := request(s, "POST", prefix+"/auth", obj{"s": secret}, nil)
		out := decode(w.Body.Bytes()).(obj)
		if out["key"] != key || out["user"] != user {
			t.Fatal(out)
		}
	}
	if last(s.db, s.url)["seq"] != int64(1) {
		t.Fatal("duplicate migration")
	}
	if !valid(key, "test", obj{"display": "<测试>&\u2028\\u2028", "num": 1e-7}, "fbc8b7bdce311666772d1d660e7367261af5ad3da2752f6c4ea473cdbb5cb33c4ff10931272aa070c4db5640007c947d8bdea092485584c562f57c6337696c0d") {
		t.Fatal("Node signature mismatch")
	}
	mux := http.NewServeMux()
	registry.Store(mux, s)
	defer registry.Delete(mux)
	h := Wrap(mux, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, identity.FederationUser(r.Context())) }))
	path := "/api/skipSegments/?a=1"
	signed := func(nonce string) map[string]string {
		d := obj{"origin": s.url, "key": s.pub, "path": path, "method": "POST", "nonce": nonce, "body": obj{}, "time": time.Now().UnixMilli()}
		d["sig"] = sign(s.key, "request", d)
		return map[string]string{"X-BSB-Auth": base64.RawURLEncoding.EncodeToString(jsonBytes(d))}
	}
	auth := signed(strings.Repeat("a", 22))
	if w := request(h, "POST", path, obj{}, auth); w.Body.String() != account(s.pub) {
		t.Fatal(w.Code, w.Body)
	}
	if w := request(h, "POST", path, obj{}, auth); w.Code != 401 {
		t.Fatal("accepted replay")
	}
	if w := request(h, "POST", path, obj{"userID": secret}, auth); w.Code != 401 {
		t.Fatal("ambiguous principal")
	}
	path = "/api/myActivity?kind=votes&page=1"
	activityAuth := signed(strings.Repeat("z", 22))
	if w := request(h, "POST", path, obj{}, activityAuth); w.Body.String() != account(s.pub) {
		t.Fatal(w.Code, w.Body)
	}
	if w := request(h, "POST", path, obj{}, activityAuth); w.Code != 401 {
		t.Fatal("activity replay")
	}
	path = "/api/skipSegments/?a=1"
	rule := obj{"user": account(s.pub), "allow": false, "action": "submit"}
	if request(s, "POST", prefix+"/admin/permissions", rule, nil).Code != 403 {
		t.Fatal("missing signature accepted")
	}
	if w := adminRequest(s, "POST", prefix+"/admin/permissions", rule); w.Code != 200 {
		t.Fatal(w.Body)
	}
	if request(h, "POST", path, obj{}, signed(strings.Repeat("b", 22))).Code != 403 {
		t.Fatal("denied write accepted")
	}
	rule["user"] = user
	adminRequest(s, "POST", prefix+"/admin/permissions", rule)
	if request(h, "POST", path, obj{"userID": secret}, nil).Code != 403 {
		t.Fatal("denied legacy write accepted")
	}
}
func TestSyncAndProfile(t *testing.T) {
	a := fixture(t, "https://a.example")
	b := fixture(t, "https://b.example")
	id := digest("actor")
	exec(a.app, "INSERT INTO userNames VALUES(?,?)", id, "public")
	exec(a.app, "INSERT INTO sponsorTimes VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL,NULL)", "shared", id, "v", "2", 0, 2, "intro", "skip", 1, 0, 0)
	exec(a.app, "INSERT INTO portVideo VALUES(?,?,?,?,?,?,?)", "shared", id, "BV1Me7wzSEUz", "p4UoJ205kdQ", "2", 0, 0)
	a.scan()
	a.scan()
	exec(a.app, "UPDATE portVideo SET votes=1")
	a.scan()
	exec(a.app, "UPDATE portVideo SET hidden=1")
	a.scan()
	if last(a.db, a.url)["seq"] != int64(5) {
		t.Fatal("unexpected scan height")
	}
	exec(b.db, "INSERT INTO peers(url,mode) VALUES(?,'trusted')", a.url)
	exec(a.db, "INSERT INTO peers(url,mode) VALUES('https://blocked.example','blocked')")
	read := func(_ string, path string, _ int64, _ obj) (any, error) {
		w := request(a, "GET", path, nil, nil)
		return parse(w.Body.Bytes())
	}
	b.syncPeer(a.url, read)
	b.syncPeer(a.url, read)
	p := b.profile(t.Context(), id, url.Values{})
	if p["username"] != "public" || len(p["current"].([]obj)) != 2 || len(p["history"].([]obj)) != 5 || !b.blocked(b.db)["https://blocked.example"] {
		t.Fatal(p)
	}
	if fmt.Sprint(p["history"].([]obj)[1]["changed"]) != "[votes]" {
		t.Fatal(p)
	}
	exec(b.app, "INSERT INTO shadowBannedUsers VALUES(?)", id)
	p = b.profile(t.Context(), id, nil)
	if p["username"] != nil || len(p["current"].([]obj)) != 0 || p["history"].([]obj)[0]["allowed"] != false {
		t.Fatal(p)
	}
	exec(a.app, "UPDATE userNames SET userName='changed'")
	a.scan()
	exec(a.app, "UPDATE sponsorTimes SET hidden=1")
	a.scan()
	events := must(read("", prefix+"/feed?after=5", 0, nil)).([]any)
	events[1].(obj)["sig"] = strings.Repeat("0", 128)
	if attempt(func() { b.receive(a.url, a.pub, events) }) == nil || last(b.db, a.url)["seq"] != int64(5) {
		t.Fatal("tampered batch committed")
	}
	exec(b.db, "UPDATE peers SET key=? WHERE url=?", b.pub, a.url)
	if attempt(func() { b.syncPeer(a.url, read) }) == nil {
		t.Fatal("pin changed")
	}
	exec(b.db, "UPDATE peers SET mode='blocked' WHERE url=?", a.url)
	if len(b.profile(t.Context(), id, nil)["history"].([]obj)) != 0 {
		t.Fatal("blocked origin visible")
	}
}
func TestPeerAddresses(t *testing.T) {
	for _, ip := range []string{"127.0.0.1", "10.1.2.3", "100.64.1.1", "169.254.169.254", "192.168.1.1", "::1", "224.0.0.1", "255.255.255.255"} {
		if publicIP(netip.MustParseAddr(ip)) {
			t.Fatal(ip)
		}
	}
	if !publicIP(netip.MustParseAddr("1.1.1.1")) {
		t.Fatal("public address rejected")
	}
	s := fixture(t, "https://peer.example")
	if _, err := s.readPeer("https://127.0.0.1", "/", 8192, nil); err != invalid {
		t.Fatal("loopback resolved", err)
	}
}

func TestBindingTrustAndConflicts(t *testing.T) {
	a := fixture(t, "https://a.example")
	b := fixture(t, "https://b.example")
	target := fixture(t, "https://target.example")
	user := digest("legacy A")
	other := digest("legacy B")
	for _, peer := range []struct {
		s    *service
		user string
	}{{a, user}, {b, other}} {
		origin := peer.s
		signed := obj{"origin": origin.url, "user": peer.user, "key": target.pub}
		origin.append(origin.db, "derived", peer.user, obj{"key": target.pub, "acceptance": sign(target.key, "derived", signed)})
		target.discover(target.db, origin.url)
		e := request(origin, "GET", prefix+"/feed", nil, nil)
		target.receive(origin.url, origin.pub, decode(e.Body.Bytes()).([]any))
	}
	if target.binding(target.pub) != account(target.pub) {
		t.Fatal("untrusted binding accepted")
	}
	exec(target.db, "UPDATE peers SET mode='trusted' WHERE url=?", a.url)
	if target.binding(target.pub) != user {
		t.Fatal("trusted identity unavailable")
	}
	exec(target.db, "UPDATE peers SET mode='trusted' WHERE url=?", b.url)
	if attempt(func() { target.binding(target.pub) }) == nil {
		t.Fatal("conflicting identities accepted")
	}
	exec(target.db, "UPDATE peers SET mode='blocked' WHERE url=?", a.url)
	if target.binding(target.pub) != other {
		t.Fatal("blocked binding selected")
	}
	localUser := digest("local")
	target.append(target.db, "derived", localUser, obj{"key": target.pub, "acceptance": sign(target.key, "derived", obj{"origin": target.url, "user": localUser, "key": target.pub})})
	if target.binding(target.pub) != localUser {
		t.Fatal("local binding lost precedence")
	}
}

func TestDirectoryAndReports(t *testing.T) {
	s := fixture(t, "http://localhost:9000")
	s.adminKey = s.pub
	for i := 0; i < 12; i++ {
		u := fmt.Sprintf("https://peer-%02d.example", i)
		w := adminRequest(s, "POST", prefix+"/admin/peers", obj{"url": u, "mode": "normal"})
		if w.Code != 200 {
			t.Fatal(w.Body)
		}
	}
	adminRequest(s, "POST", prefix+"/admin/peers", obj{"url": "https://peer-hidden.example", "mode": "blocked"})
	w := request(s, "GET", prefix+"/servers?q=PEER&page=3&size=10", nil, nil)
	out := decode(w.Body.Bytes()).(obj)
	if out["page"] != float64(2) || out["total"] != float64(12) || len(out["items"].([]any)) != 2 {
		t.Fatal(out)
	}
	w = adminRequest(s, "GET", prefix+"/admin?peersPage=10&rulesPage=1&blockedPage=1", nil)
	out = decode(w.Body.Bytes()).(obj)
	if out["pagination"].(obj)["peers"].(obj)["page"] != float64(1) {
		t.Fatal(out)
	}
	if adminRequest(s, "GET", prefix+"/admin?peersPage=0", nil).Code != 400 || request(s, "GET", prefix+"/servers?page=1&size=3", nil, nil).Code != 400 {
		t.Fatal("invalid pagination accepted")
	}
	p := fixture(t, "https://node.example")
	if request(s, "POST", prefix+"/announce", p.descriptor(), nil).Code != 200 {
		t.Fatal("valid announcement rejected")
	}
	bad := p.descriptor()
	bad["body"].(obj)["url"] = "https://other.example"
	if request(s, "POST", prefix+"/announce", bad, nil).Code != 400 {
		t.Fatal("tampered announcement accepted")
	}
	if adminRequest(s, "POST", prefix+"/admin/sync", obj{"url": p.url}).Code != 409 {
		t.Fatal("loopback initiated pull")
	}
	for _, path := range []string{"//elsewhere.example", "/api/federation/feed", "/userid/../../admin"} {
		if request(p, "GET", prefix+"/report?server="+url.QueryEscape(official)+"&path="+url.QueryEscape(path), nil, nil).Code != 400 {
			t.Fatal(path)
		}
	}
}

// Set FEDERATION_TEST_POSTGRES to a disposable cluster DSN with CREATE DATABASE privileges.
func TestPostgresCapture(t *testing.T) {
	dsn := os.Getenv("FEDERATION_TEST_POSTGRES")
	if dsn == "" {
		t.Skip("PostgreSQL fixture not configured")
	}
	admin := must(sql.Open("postgres", dsn))
	defer admin.Close()
	name := fmt.Sprintf("federation_test_%d", time.Now().UnixNano())
	exec(admin, "CREATE DATABASE "+name)
	defer exec(admin, "DROP DATABASE "+name)
	u := must(url.Parse(dsn))
	u.Path = "/" + name
	db := must(sql.Open("postgres", u.String()))
	defer db.Close()
	exec(db, `CREATE TABLE "sponsorTimes"("UUID" text,"userID" text,"videoID" text,cid text,"startTime" real,"endTime" real,category text,"actionType" text,votes numeric,hidden numeric,"shadowHidden" numeric);CREATE TABLE "userNames"("userID" text,"userName" text);CREATE TABLE "portVideo"("UUID" text,"userID" text,"bvID" text,"ytbID" text,cid text,votes numeric,hidden numeric);`)
	exec(db, `ALTER TABLE "sponsorTimes" ADD COLUMN views numeric DEFAULT 0, ADD COLUMN "videoDuration" real DEFAULT 90`)
	s := fixture(t, "http://localhost:9000")
	s.app = db
	s.pg = true
	s.scan()
	user := digest("pg actor")
	exec(db, `INSERT INTO "sponsorTimes" VALUES('s',$1,'v','2',1,2,'intro','skip',0,0,0)`, user)
	exec(db, `INSERT INTO "portVideo" VALUES('p',$1,'BV1Me7wzSEUz','p4UoJ205kdQ','2',2,0)`, user)
	exec(db, `INSERT INTO "userNames" VALUES($1,'First')`, user)
	s.scan()
	if number(last(s.db, s.url)["seq"]) != 3 {
		t.Fatal("scanning numeric columns must match captured events")
	}
	set(s.db, "segmentsCursor", "z")
	exec(db, `UPDATE "sponsorTimes" SET views=views+4; UPDATE "sponsorTimes" SET views=views+1,"videoDuration"=123.5`)
	if len(rows(db, `SELECT ticket FROM public.bsb_federation_stats`)) != 1 {
		t.Fatal("expected one pending UUID")
	}
	s.scan()
	if r := first(s.db, `SELECT * FROM stats_out WHERE uuid='s'`); r["views"] != int64(5) || r["duration"] != 123.5 || number(last(s.db, s.url)["seq"]) != 3 || len(rows(db, `SELECT ticket FROM public.bsb_federation_stats`)) != 0 {
		t.Fatalf("stats-only update: %v", r)
	}
	exec(db, `DELETE FROM "sponsorTimes"; DELETE FROM "portVideo"; UPDATE "userNames" SET "userName"='Second'`)
	s.scan()
	s.scan()
	out := rows(s.db, "SELECT kind FROM events ORDER BY seq")
	var kinds []string
	for _, r := range out {
		kinds = append(kinds, text(r["kind"]))
	}
	if strings.Join(kinds, ",") != "segment,port,name,withdraw,unport,name" {
		t.Fatal(kinds)
	}
	if len(rows(db, "SELECT id FROM public.bsb_federation_changes")) != 0 {
		t.Fatal("outbox not drained")
	}
}
func TestRegisterAndClose(t *testing.T) {
	mux := http.NewServeMux()
	s := fixture(t, "http://localhost:9000")
	t.Setenv("BSB_FEDERATION_DIR", t.TempDir())
	t.Setenv("BSB_FEDERATION_ORIGIN", "http://public.example")
	if Register(mux, s.app, false, s.config) == nil {
		t.Fatal("invalid origin accepted")
	}
	t.Setenv("BSB_FEDERATION_ORIGIN", s.url)
	if err := Register(mux, s.app, false, s.config); err != nil {
		t.Fatal(err)
	}
	if w := request(mux, "GET", prefix+"/node", nil, nil); w.Code != 200 {
		t.Fatal(w.Body)
	}
	Close(mux)
	Close(mux)
	if _, ok := registry.Load(mux); ok {
		t.Fatal("service still registered")
	}
}

func TestNodeJournalCompatibility(t *testing.T) {
	// Signed by the retired Node v1 implementation, including non-ASCII and HTML characters.
	const feed = `[{"body":{"at":1797170257649,"data":{"name":"<用户> & ☃"},"key":"b4a5d5e6c1c35e33fc88b3f92ace80e026783372c272259c445ba3d4eec7b88e","kind":"name","origin":"https://origin.example","prev":null,"seq":1,"user":"50c9c4aeb40b5b206b6d98f516f8b8c0efd29ce2e56a76b345fb9240c225a1b7"},"sig":"bbe49e5adcd9d9c4b82bc2c2b8ece23cbdac999e721e72f6bee6137d910eee71101a4d8dbf2c2925a56501855f0c21eb9e427b3ec03cc6584396e10fb208c005"}]`
	s := fixture(t, "https://replica.example")
	events := decode([]byte(feed)).([]any)
	s.receive("https://origin.example", text(events[0].(obj)["body"].(obj)["key"]), events)
	if last(s.db, "https://origin.example")["id"] != "0dc9adf4359011b08db7bdb8e92b6f7532c7034b08c3df448ddef8a2d155b157" {
		t.Fatal("legacy event hash changed")
	}
}
