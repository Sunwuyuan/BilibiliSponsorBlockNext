package federation

import (
	"database/sql"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestProfileIndexedLookups(t *testing.T) {
	s := fixture(t, "https://local.example")
	checkPlan := func(query string, searches ...string) {
		t.Helper()
		args := make([]any, strings.Count(query, "?"))
		var plan []string
		for _, row := range rows(s.db, "EXPLAIN QUERY PLAN "+query, args...) {
			detail := text(row["detail"])
			if strings.HasPrefix(detail, "SEARCH ") {
				plan = append(plan, detail)
			}
		}
		for i, search := range searches {
			if len(plan) <= i || !strings.Contains(plan[i], search) {
				t.Fatalf("expected indexed lookup %q at step %d, got %v for %s", search, i, plan, query)
			}
		}
	}
	// An origin-only lookup walks every object on the node, even for a missing user.
	for _, n := range []int{1, 2, 8} {
		checkPlan(profileBindingsSQL(n), "(origin=? AND user=?)", "(origin=? AND key=?)", "(native=? AND origin=?)")
		checkPlan(profileNameSQL(1, n), "(origin=? AND object=?)", "(origin=? AND seq=?)")
		checkPlan(profileNameSQL(3, n), "(origin=? AND object=?)", "(origin=? AND seq=?)")
		filter := "e.user IN (" + marks(n) + ") AND e.origin NOT IN (?,?)"
		checkPlan(profileHistorySQL(filter), "user_history (user=? AND n<?)", "object_event (origin=? AND seq=?)")
		checkPlan(profileCurrentSQL(filter), "user_history (user=? AND n<?)", "object_event (origin=? AND seq=?)")
		checkPlan(profileOriginsSQL(filter), "user_history (user=?)")
	}
	checkPlan(profilePreviousSQL, "object_history (origin=? AND <expr>=? AND seq<?)")
}

func TestProfileNamesAndOrigins(t *testing.T) {
	s := fixture(t, "http://localhost:9000")
	const trusted, normal = "https://a.example", "https://b.example"
	key, user := digest("key"), digest("legacy")
	native := account(key)
	exec(s.db, `INSERT INTO peers(url,mode) VALUES(?,'trusted'),(?,'normal')`, trusted, normal)
	exec(s.db, `INSERT INTO derived_links VALUES(?,?,?,?,1)`, s.url, key, user, native)
	s.appendAt(s.db, "name", user, 500, obj{"name": "superseded"})
	s.appendAt(s.db, "name", user, 100, obj{"name": "local"})
	for i, origin := range []string{trusted, normal} {
		insert(s.db, obj{"body": obj{"format": eventVersion, "origin": origin, "user": native, "seq": 1,
			"at": 200 + i, "kind": "name", "data": obj{"name": origin}}})
	}
	for _, id := range []string{key, user, native} {
		p := s.profile(t.Context(), id, nil)
		if p["username"] != trusted || !slices.Equal(p["activityOrigins"].([]any), []any{s.url, trusted, normal}) || len(p["contributionOrigins"].([]any)) != 0 {
			t.Fatal(id, p)
		}
	}
	exec(s.db, `INSERT INTO denied VALUES(?,'name')`, native)
	if p := s.profile(t.Context(), key, nil); p["username"] != nil || len(p["current"].([]obj)) != 1 {
		t.Fatal(p)
	}
	exec(s.db, `UPDATE peers SET mode='blocked' WHERE url=?`, trusted)
	p := s.profile(t.Context(), key, nil)
	if p["username"] != "local" || !slices.Equal(p["activityOrigins"].([]any), []any{s.url, normal}) {
		t.Fatal(p)
	}
}

func TestProfilePagination(t *testing.T) {
	s := fixture(t, "http://localhost:9000")
	user := digest("profile")
	transaction(s.db, func(tx *sql.Tx) {
		for i := range 52 {
			s.append(tx, "port", user, obj{"uuid": fmt.Sprintf("p%d", i), "video": "BV1Me7wzSEUz", "youtube": "p4UoJ205kdQ", "cid": "2", "votes": 1})
		}
		s.append(tx, "unport", user, obj{"uuid": "p51"})
	})
	p := s.profile(t.Context(), user, nil)
	if p["next"] != int64(4) || p["nextCurrent"] != int64(2) || !slices.Equal(p["contributionOrigins"].([]any), []any{s.url}) {
		t.Fatal(p["next"], p["nextCurrent"], p["contributionOrigins"])
	}
	p = s.profile(t.Context(), user, url.Values{"before": {"4"}, "beforeCurrent": {"2"}})
	if len(p["history"].([]obj)) != 3 || len(p["current"].([]obj)) != 1 || p["next"] != nil || p["nextCurrent"] != nil {
		t.Fatal(p)
	}
}

func TestProfileIndependentOfWriter(t *testing.T) {
	s := fixture(t, "http://localhost:9000")
	id := digest("user")
	s.append(s.db, "name", id, obj{"name": "committed"})
	s.mu.Lock()
	tx := must(s.db.Begin())
	s.append(tx, "name", id, obj{"name": "pending"})
	done := make(chan string, 1)
	go func() {
		w := request(s, http.MethodGet, prefix+"/users/"+id, nil, nil)
		done <- w.Body.String()
	}()
	defer s.mu.Unlock()
	defer tx.Rollback()
	select {
	case body := <-done:
		if decode([]byte(body)).(obj)["username"] != "committed" {
			t.Fatal(body)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("profile read blocked behind writer")
	}
}
