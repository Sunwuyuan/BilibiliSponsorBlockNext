package federation

import (
	"net/http"
	"testing"
	"time"
)

func TestCommunityOfflineHistory(t *testing.T) {
	s := fixture(t, "http://localhost:9999")
	mux := http.NewServeMux()
	registry.Store(mux, s)
	t.Cleanup(func() { registry.Delete(mux) })
	peer := fixture(t, "https://offline.example")
	exec(s.db, "INSERT INTO peers(url,key,error) VALUES(?,?,'sync failed')", peer.url, peer.pub)
	now := time.Date(2026, 1, 31, 16, 1, 0, 0, time.UTC)
	actor := digest("actor")
	add := func(user, id, kind string, at time.Time) {
		data := obj{"uuid": id}
		if kind == "segment" {
			data = obj{"uuid": id, "video": "video", "cid": "1", "start": 1.0, "end": 2.0, "category": "sponsor", "action": "skip", "votes": 1}
		}
		l := last(s.db, peer.url)
		b := obj{"origin": peer.url, "key": peer.pub, "seq": number(l["seq"]) + 1, "prev": l["id"], "kind": kind, "user": user, "data": data, "at": at.UnixMilli()}
		s.receive(peer.url, peer.pub, []any{obj{"body": b, "sig": sign(peer.key, "operation", b)}})
	}
	stats := func() CommunityStats {
		v, err := Community(t.Context(), mux, now)
		if err != nil {
			t.Fatal(err)
		}
		return v
	}
	add(actor, "first", "segment", now.Add(-2*time.Minute))
	add(actor, "first", "segment", now)
	add(actor, "second", "segment", now)
	add(actor, "third", "segment", now)
	add("PORT", "system", "segment", now)
	add(digest("old"), "old", "segment", now.AddDate(0, 0, -30))
	add(digest("old"), "old", "withdraw", now)
	got := stats()
	if got.Active30 != 1 || got.CoveredVideos != 1 || got.Days["2026-01-31"] != (DailyActivity{1, 1, 1}) || got.Days["2026-02-01"] != (DailyActivity{1, 2, 0}) {
		t.Fatal(got)
	}
	add(actor, "first", "withdraw", now)
	if got := stats(); got.Days["2026-01-31"].Submissions != 1 || got.Days["2026-02-01"].Videos != 1 {
		t.Fatal(got)
	}
	exec(s.db, "UPDATE peers SET mode='blocked' WHERE url=?", peer.url)
	if got := stats(); len(got.Days) != 0 || got.Active30 != 0 || got.CoveredVideos != 0 {
		t.Fatal(got)
	}
}
