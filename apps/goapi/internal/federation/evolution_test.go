package federation

import (
	"fmt"
	"net/url"
	"strings"
	"testing"
)

func TestSignedHeadAndFormat(t *testing.T) {
	a, b := fixture(t, "https://a.example"), fixture(t, "https://b.example")
	b.discover(b.db, a.url)
	a.append(a.db, "name", digest("user"), obj{"name": "first"})
	desc := a.descriptor()
	read := func(_ string, path string, _ int64, _ obj) (any, error) {
		if path == prefix+"/node" {
			return parse(jsonBytes(desc))
		}
		return parse(request(a, "GET", path, nil, nil).Body.Bytes())
	}
	body := desc["body"].(obj)
	body["headId"] = digest("different")
	resign := func() { desc["sig"] = sign(a.key, "node", body) }
	resign()
	reject := func(reason string) {
		t.Helper()
		err := attempt(func() { b.syncPeer(a.url, read) })
		if err == nil || err.Error() != reason {
			t.Fatalf("wanted %s, got %v", reason, err)
		}
	}
	reject(forkDetected)
	if !b.blocked(b.db)[a.url] || b.policyRevision() != 1 {
		t.Fatal("conflicting head did not trigger ban")
	}
	unbanFixture(t, b, a.url)
	if last(b.db, a.url)["id"] != nil {
		t.Fatal("bad page committed")
	}
	body["headId"] = last(a.db, a.url)["id"]
	resign()
	a.append(a.db, "name", digest("user"), obj{"name": "second"})
	b.syncPeer(a.url, read)
	if last(b.db, a.url)["id"] != body["headId"] {
		t.Fatal("advanced beyond advertised head")
	}
	body["headId"] = digest("fork")
	resign()
	reject(forkDetected)
	unbanFixture(t, b, a.url)
	body["format"] = 2
	resign()
	reject(upgradeRequired)
	if b.blocked(b.db)[a.url] {
		t.Fatal("unsupported format triggered ban")
	}
	page := decode(request(a, "GET", prefix+"/feed?after=1", nil, nil).Body.Bytes()).([]any)
	e := page[0].(obj)
	op := e["body"].(obj)
	op["format"] = 2
	e["sig"] = sign(a.key, "operation", op)
	if attempt(func() { b.receive(a.url, a.pub, page) }) == nil {
		t.Fatal("accepted future event")
	}
	delete(op, "format")
	e["sig"] = sign(a.key, "operation", op)
	b.receive(a.url, a.pub, page)
	if number(last(b.db, a.url)["seq"]) != 2 {
		t.Fatal("legacy event rejected")
	}
}

func unbanFixture(t *testing.T, s *service, u string) {
	t.Helper()
	s.token = "operator"
	if request(s, "POST", prefix+"/admin/peers", obj{"url": u, "mode": "normal"}, map[string]string{"Authorization": "Bearer operator"}).Code != 200 || s.blocked(s.db)[u] || setting(s.db, "banReason:"+u) != nil {
		t.Fatal("admin unban failed")
	}
}

func TestDirectIntegrityBan(t *testing.T) {
	a, b := fixture(t, "https://origin.example"), fixture(t, "https://receiver.example")
	b.discover(b.db, a.url)
	a.append(a.db, "name", digest("actor"), obj{"name": "authentic"})
	read := inMemoryNetwork(a)
	bad := a.descriptor()
	bad["sig"] = "bad"
	if request(b, "POST", prefix+"/announce", bad, nil).Code != 400 || b.blocked(b.db)[a.url] {
		t.Fatal("unverified announcement penalized a third party")
	}
	if err, _ := b.syncWithFallback(a.url, inMemoryNetwork()); err == nil || b.blocked(b.db)[a.url] {
		t.Fatal("offline peer banned")
	}
	err, _ := b.syncWithFallback(a.url, func(u, path string, limit int64, p obj) (any, error) {
		v, e := read(u, path, limit, p)
		if strings.Contains(path, "/feed?") {
			v.([]any)[0].(obj)["body"].(obj)["data"].(obj)["name"] = "changed"
		}
		return v, e
	})
	if err == nil || !b.blocked(b.db)[a.url] || setting(b.db, "banReason:"+a.url) != "invalid event signature" || last(b.db, a.url)["id"] != nil {
		t.Fatal("missing direct ban or invalid page persisted")
	}
	if got := b.descriptor()["body"].(obj)["blocks"].([]string); len(got) != 1 || got[0] != a.url {
		t.Fatal(got)
	}
}

func TestDiscoveryWithoutOfficial(t *testing.T) {
	t.Setenv("BSB_FEDERATION_SEEDS", "https://seed.example")
	s := fixture(t, "http://localhost:9001")
	s.discover(s.db, "https://seed.example")
	s.discover(s.db, official)
	seed := fixture(t, "https://seed.example")
	a, b := fixture(t, "https://a.example"), fixture(t, "https://b.example")
	c := fixture(t, "https://c.example")
	exec(s.db, "UPDATE peers SET mode='blocked' WHERE url=?", official)
	if request(s, "POST", prefix+"/announce", c.descriptor(), nil).Code != 200 || first(s.db, "SELECT mode FROM peers WHERE url=?", c.url)["mode"] != "normal" {
		t.Fatal("self-announcement did not enter active peers")
	}
	pull := func(from *service, hints ...string) {
		d := from.descriptor()
		body := d["body"].(obj)
		body["peers"] = hints
		d["sig"] = sign(from.key, "node", body)
		s.syncPeer(from.url, func(string, string, int64, obj) (any, error) { return parse(jsonBytes(d)) })
	}
	pull(seed, a.url)
	pull(a, b.url)
	if first(s.db, "SELECT mode FROM peers WHERE url=?", b.url)["mode"] != "normal" {
		t.Fatal("missing indirect peer")
	}
	if got := s.descriptor()["body"].(obj)["peers"].([]string); len(got) != 4 {
		t.Fatal(got)
	}
}

func inMemoryNetwork(nodes ...*service) peerReader {
	return func(server, path string, _ int64, _ obj) (any, error) {
		for _, n := range nodes {
			if server == n.url {
				w := request(n, "GET", path, nil, nil)
				if w.Code != 200 {
					return nil, peerStatus(w.Code)
				}
				return parse(w.Body.Bytes())
			}
		}
		return nil, fmt.Errorf("unreachable")
	}
}

func TestDirectoryAndAdminBeyondFirstPage(t *testing.T) {
	a, b := fixture(t, "https://a.example"), fixture(t, "https://b.example")
	for i := range 160 {
		exec(a.db, "INSERT INTO peers(url,mode,error) VALUES(?,'normal','sync failed'),(?,'blocked',NULL)", fmt.Sprintf("https://peer-%03d.example", i), fmt.Sprintf("https://ban-%03d.example", i))
	}
	exec(b.db, "INSERT INTO peers(url,mode) VALUES(?,'trusted')", a.url)
	b.syncPeer(a.url, inMemoryNetwork(a))
	if len(b.blocked(b.db)) != 160 || first(b.db, "SELECT 1 FROM peers WHERE url='https://peer-159.example'") == nil {
		t.Fatal("missing directory tail")
	}
	admin := a.adminState(url.Values{"filter": {"error"}, "q": {"159"}, "peersPage": {"1"}})
	if len(admin["peers"].([]obj)) != 1 || admin["metrics"].(map[string]int)["error"] != 160 {
		t.Fatal("filter applied before counting or after paging")
	}
}

func TestOfflineOriginRelay(t *testing.T) {
	a, b, c := fixture(t, "https://a.example"), fixture(t, "https://b.example"), fixture(t, "https://c.example")
	c.discover(c.db, a.url)
	c.discover(c.db, b.url)
	b.discover(b.db, a.url)
	c.syncPeer(a.url, inMemoryNetwork(a))
	for i := range 100 {
		a.append(a.db, "name", digest("user"), obj{"name": fmt.Sprint(i)})
	}
	b.syncPeer(a.url, inMemoryNetwork(a))
	c.syncPeer(b.url, inMemoryNetwork(b))
	read := inMemoryNetwork(b)
	tamper := func(u, path string, n int64, p obj) (any, error) {
		v, err := read(u, path, n, p)
		if strings.Contains(path, "/feed?") {
			v.([]any)[0].(obj)["sig"] = "invalid"
		}
		return v, err
	}
	if err, _ := c.syncWithFallback(a.url, tamper); err == nil || last(c.db, a.url)["id"] != nil {
		t.Fatal("tampered relay accepted")
	}
	if !c.blocked(c.db)[b.url] || c.blocked(c.db)[a.url] {
		t.Fatal("wrong party banned")
	}
	unbanFixture(t, c, b.url)
	if err, via := c.syncWithFallback(a.url, read); err != nil || !via || last(c.db, a.url)["id"] != last(a.db, a.url)["id"] {
		t.Fatal("failed relay", err)
	}
	c.token = "operator"
	admin := map[string]string{"Authorization": "Bearer operator"}
	path := prefix + "/feed?origin=" + url.QueryEscape(a.url)
	for _, mode := range []string{"blocked", "normal"} {
		if request(c, "POST", prefix+"/admin/peers", obj{"url": a.url, "mode": mode}, admin).Code != 200 {
			t.Fatal("change policy")
		}
		w := request(c, "GET", path, nil, nil)
		if (w.Code == 200) != (mode == "normal") || last(c.db, a.url)["seq"] != int64(100) {
			t.Fatal("ban must stop distribution and preserve history")
		}
	}
}

func TestScanOnlyDeletionIsAnEvent(t *testing.T) {
	s := fixture(t, "http://localhost:9999")
	id := digest("actor")
	exec(s.app, "INSERT INTO userNames VALUES(?, 'name')", id)
	exec(s.app, "INSERT INTO sponsorTimes VALUES('s',?,'v','1',1,2,'sponsor','skip',0,0,0)", id)
	s.scan()
	exec(s.app, "DELETE FROM userNames; DELETE FROM sponsorTimes")
	s.scan()
	s.scan()
	history := rows(s.db, "SELECT kind FROM events ORDER BY seq")
	if len(history) != 4 || history[2]["kind"] != "withdraw" || history[3]["kind"] != "name" {
		t.Fatal(history)
	}
}

func TestUpdateSource(t *testing.T) {
	sha := strings.Repeat("a", 40)
	data := `{"workflow_runs":[{"head_branch":"master","conclusion":"success","head_sha":"` + sha + `"}]}`
	if latestBuild(strings.NewReader(data)) != sha || latestBuild(strings.NewReader(strings.ReplaceAll(data, "success", "failure"))) != "" {
		t.Fatal("unexpected build selection")
	}
}
