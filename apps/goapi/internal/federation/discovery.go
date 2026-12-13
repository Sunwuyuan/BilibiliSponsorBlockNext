package federation

import (
	"database/sql"
	"net/url"
	"slices"
	"time"
)

type peerReader func(string, string, int64, obj) (any, error)

// Only attribute a bad response to the HTTPS endpoint we actually contacted.
// In particular, /announce is unsolicited and cannot trigger a third-party ban.
// Run after the failing page transaction and its lock have unwound.
func (s *service) enforceIntegrity(endpoint string) {
	r := recover()
	if r == nil {
		return
	}
	if reason, ok := r.(integrityFailure); ok {
		s.locked(func() {
			transaction(s.db, func(tx *sql.Tx) {
				if must(exec(tx, `UPDATE peers SET mode='blocked' WHERE url=? AND mode!='blocked'`, endpoint).RowsAffected()) == 0 {
					return
				}
				set(tx, "banReason:"+endpoint, string(reason))
				set(tx, "bannedAt:"+endpoint, time.Now().UTC().Format(time.RFC3339))
				exec(tx, `INSERT INTO settings VALUES('policyRev','1') ON CONFLICT(k) DO UPDATE SET v=v+1`)
			})
		})
	}
	panic(r)
}

func (s *service) learn(db store, source string, hints []any) {
	blocked := s.blocked(db)
	for _, hint := range hints {
		u := text(hint)
		if u != s.url && !blocked[u] && s.discover(db, u) {
			exec(db, "INSERT OR IGNORE INTO discovery(url,source) VALUES(?,?)", u, source)
		}
	}
}

// A page bounds one response only. Walk the sorted directory by URL so a new
// entry on an earlier page cannot shift the rest of the traversal.
func (s *service) directory(kind, after string) obj {
	check(kind == "peers" || kind == "blocks")
	blocked := s.blocked(s.db)
	items := []string{}
	more := false
	for _, p := range peers(s.db) {
		u := text(p["url"])
		if u <= after || kind == "peers" && blocked[u] || kind == "blocks" && p["mode"] != "blocked" {
			continue
		}
		if len(items) == 64 {
			more = true
			break
		}
		items = append(items, u)
	}
	return obj{"url": s.url, "kind": kind, "after": after, "items": items, "more": more, "rev": s.policyRevision()}
}

func readDirectory(read peerReader, b obj, kind string) []any {
	items := b[kind].([]any)
	for _, v := range items {
		check(origin(text(v)))
	}
	server := text(b["url"])
	for more := b[kind+"More"] == true; more; {
		check(len(items) > 0)
		after := text(items[len(items)-1])
		e := must(read(server, prefix+"/directory?kind="+kind+"&after="+url.QueryEscape(after), 65536, nil)).(obj)
		page := e["body"].(obj)
		verifyIntegrity(valid(text(b["key"]), "directory", page, e["sig"]), "invalid directory signature")
		check(page["url"] == server && page["after"] == after && page["kind"] == kind)
		if kind == "blocks" {
			check(page["rev"] == b["rev"])
		}
		next := page["items"].([]any)
		more = page["more"].(bool)
		check(!more || len(next) > 0)
		for _, item := range next {
			u := text(item)
			check(origin(u) && u > after)
			after = u
		}
		items = append(items, next...)
	}
	return items
}

func (s *service) recordPull(u string, err error) {
	var msg any
	if err != nil {
		msg = "sync failed"
		if slices.Contains([]string{upgradeRequired, forkDetected, rollbackDetected}, err.Error()) {
			msg = err.Error()
		}
	}
	transaction(s.db, func(tx *sql.Tx) {
		exec(tx, "UPDATE peers SET error=? WHERE url=?", msg, u)
		exec(tx, "INSERT OR IGNORE INTO discovery(url) VALUES(?)", u)
		if err == nil {
			exec(tx, "UPDATE discovery SET failures=0,retry=0 WHERE url=?", u)
		} else {
			exec(tx, `UPDATE discovery SET retry=?+60*(1<<min(failures,6)),failures=failures+1 WHERE url=?`, time.Now().Unix(), u)
		}
	})
}
