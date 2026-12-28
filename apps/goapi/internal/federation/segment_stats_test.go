package federation

import (
	"fmt"
	"net/url"
	"strings"
	"testing"
)

func TestStatsSignedUpdates(t *testing.T) {
	a, b := fixture(t, "https://a.example"), fixture(t, "https://b.example")
	b.discover(b.db, a.url)
	read := inMemoryNetwork(a)
	exec(a.app, `INSERT INTO sponsorTimes VALUES('id',?,'v','2',1,5,'intro','skip',1,0,0,42,120.5)`, digest("user"))
	a.scan()
	// An old peer offers only the original 8-field event.
	b.syncPeer(a.url, func(server, path string, limit int64, post obj) (any, error) {
		v, err := read(server, path, limit, post)
		if path == prefix+"/node" {
			e := v.(obj)
			body := e["body"].(obj)
			delete(body, "segmentStats")
			e["sig"] = sign(a.key, "node", body)
		} else if strings.Contains(path, "segmentStats") {
			t.Fatal("unexpected stats request")
		}
		return v, err
	})
	row := func() obj {
		t.Helper()
		r := must(b.browserRecords(t.Context(), a.url, "v", ""))
		if len(r) != 1 {
			t.Fatalf("records: %+v", r)
		}
		return r[0]
	}
	old := row()
	if old["views"] != nil || old["duration"] != nil {
		t.Fatal(old)
	}
	b.syncPeer(a.url, read)
	if r := row(); r["views"] != int64(42) || r["duration"] != 120.5 {
		t.Fatal(r)
	}
	firstRev := statsRevision(a.db)
	a.scan()
	if statsRevision(a.db) != firstRev {
		t.Fatal("unchanged scan emitted a revision")
	}
	exec(a.app, `UPDATE sponsorTimes SET views=0,videoDuration=0`)
	a.scan()
	if number(last(a.db, a.url)["seq"]) != 1 {
		t.Fatal("counter changed the operation log")
	}
	for _, fault := range []string{"signature", "cid", "video", "nonce", "version", "negative", "transport"} {
		err, relayed := b.syncWithFallback(a.url, func(server, path string, limit int64, post obj) (any, error) {
			v, err := read(server, path, limit, post)
			if !strings.Contains(path, "segmentStats?") {
				return v, err
			}
			e := v.(obj)
			body := e["body"].(obj)
			item := body["items"].([]any)[0].(obj)
			switch fault {
			case "transport":
				return nil, peerStatus(503)
			case "signature":
				e["sig"] = "invalid"
				return e, nil
			case "nonce":
				body["nonce"] = "replayed"
			case "version":
				item["segment"] = 2
			case "negative":
				item["views"] = -1
			default:
				item[fault] = "wrong"
			}
			e["sig"] = sign(a.key, "segmentStats", body)
			return e, nil
		})
		if err != nil || relayed || b.blocked(b.db)[a.url] || setting(b.db, "statsError:"+a.url) == nil || row()["views"] != int64(42) {
			t.Fatalf("%s: %v, %+v", fault, err, row())
		}
	}
	b.syncPeer(a.url, read)
	if r := row(); r["views"] != int64(0) || r["duration"] != nil || r["timesubmitted"] != old["timesubmitted"] || setting(b.db, "statsError:"+a.url) != nil {
		t.Fatal(r)
	}
	exec(a.app, `UPDATE sponsorTimes SET hidden=1`)
	a.scan()
	b.syncPeer(a.url, read)
	if first(a.db, "SELECT 1 FROM stats_out") != nil || first(b.db, "SELECT 1 FROM stats_in") != nil {
		t.Fatal("withdrawal retained stats")
	}
	exec(a.app, `UPDATE sponsorTimes SET hidden=0,views=9,cid='3',videoDuration=300`)
	a.scan()
	b.syncPeer(a.url, read)
	if r := row(); r["views"] != int64(9) || r["cid"] != "3" || r["duration"] != 300.0 {
		t.Fatal(r)
	}
}

func TestStatsSnapshotResume(t *testing.T) {
	a, b := fixture(t, "https://a.example"), fixture(t, "https://b.example")
	b.discover(b.db, a.url)
	read := inMemoryNetwork(a)
	user := digest("user")
	add := func(i int) {
		exec(a.app, `INSERT INTO sponsorTimes VALUES(?,?,'v','2',1,5,'intro','skip',1,0,0,10,120)`, fmt.Sprintf("s%03d", i), user)
	}
	add(0)
	a.scan()
	b.syncPeer(a.url, read)
	set(a.db, "statsEpoch", "replacement")
	exec(a.db, `DELETE FROM stats_out`)
	exec(a.app, `UPDATE sponsorTimes SET views=4`)
	for i := 1; i <= statsPageSize; i++ {
		add(i)
	}
	a.scan()
	a.scan()
	var resume string
	b.syncPeer(a.url, func(server, path string, limit int64, post obj) (any, error) {
		if strings.Contains(path, "segmentStats?") && !strings.Contains(path, "after=0&") {
			resume = must(url.Parse(path)).Query().Get("after")
			return nil, peerStatus(503)
		}
		return read(server, path, limit, post)
	})
	if resume == "" || first(b.db, `SELECT count(*) n FROM stats_in WHERE epoch='replacement'`)["n"] != int64(statsPageSize) {
		t.Fatal("missing staged page")
	}
	if r := must(b.browserRecords(t.Context(), a.url, "v", "")); len(r) != 257 {
		t.Fatal(len(r))
	} else {
		for _, item := range r {
			if item["uuid"] == "s000" && item["views"] != int64(10) || item["uuid"] != "s000" && item["views"] != nil {
				t.Fatal("partial snapshot visible", item)
			}
		}
	}
	// A changed row from the first page moves beyond the saved cursor.
	exec(a.app, `UPDATE sponsorTimes SET views=7 WHERE UUID='s000'`)
	add(statsPageSize + 1)
	a.scan()
	a.scan()
	b.syncPeer(a.url, func(server, path string, limit int64, post obj) (any, error) {
		if strings.Contains(path, "segmentStats?") && must(url.Parse(path)).Query().Get("after") != resume {
			t.Fatalf("not resumed: %s", path)
		}
		return read(server, path, limit, post)
	})
	if len(rows(b.db, "SELECT * FROM stats_cursor")) != 1 || first(b.db, `SELECT count(*) n FROM stats_in`)["n"] != int64(statsPageSize+2) || first(b.db, `SELECT views FROM stats_in WHERE uuid='s000'`)["views"] != int64(7) {
		t.Fatal("incomplete replacement", rows(b.db, "SELECT * FROM stats_cursor"))
	}
}

func TestStatsBackfillPrunedBridge(t *testing.T) {
	local := fixture(t, "https://local.example")
	bridge := must(OpenBridgeJournal("https://bridge.example", local.url, t.TempDir(), false))
	defer bridge.Close()
	user := digest("author")
	batch := must(bridge.BeginBatch())
	if _, err := batch.ObserveSegment(user, 100, "old", "v", "1", 1, 2, "intro", "skip", 7); err != nil {
		batch.Rollback()
		t.Fatal(err)
	}
	if err := batch.Commit(); err != nil {
		t.Fatal(err)
	}
	read := func(_ string, path string, _ int64, _ obj) (any, error) {
		return parse(request(bridge, "GET", path, nil, nil).Body.Bytes())
	}
	local.discover(local.db, bridge.Origin())
	local.syncPeer(bridge.Origin(), read)
	// The pre-upgrade spool has only the head and the emitted object digest.
	exec(bridge.db, `DELETE FROM events`)
	set(bridge.db, "ackedSeq", "1")
	batch = must(bridge.BeginBatch())
	defer batch.Rollback()
	if err := batch.ResetSegmentStats(); err != nil {
		t.Fatal(err)
	}
	views := int64(56)
	if err := batch.ObserveMeasuredSegment(user, 100, "old", "v", "1", 1, 2, "intro", "skip", 7, &views, 90, 0); err != nil {
		t.Fatal(err)
	}
	if err := batch.Commit(); err != nil {
		t.Fatal(err)
	}
	local.syncPeer(bridge.Origin(), read)
	got := must(local.browserRecords(t.Context(), bridge.Origin(), "v", ""))
	if len(got) != 1 || got[0]["views"] != views || got[0]["duration"] != 90.0 || bridge.Stats().HeadSeq != 1 || bridge.Stats().StagedEvents != 0 {
		t.Fatal(got, bridge.Stats())
	}
}
