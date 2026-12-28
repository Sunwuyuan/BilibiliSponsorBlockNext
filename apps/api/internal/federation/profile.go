package federation

import (
	"context"
	"database/sql"
	"net/url"
	"sort"

	"bsb/goapi/internal/storage"
)

// Separate the three lookups so SQLite can use the matching index for each.
// UNION preserves a single binding when more than one field matches.
func profileBindingsSQL(origins int) string {
	return `SELECT origin,key,user,seq FROM (
		SELECT origin,key,user,seq FROM derived_links WHERE user=?
		UNION SELECT origin,key,user,seq FROM derived_links WHERE key=?
		UNION SELECT origin,key,user,seq FROM derived_links WHERE native=?
	) WHERE origin IN (` + marks(origins) + `) ORDER BY origin,key LIMIT 128`
}

// Local names live in the journal too, but are not projected into fed_names.
// Probe the current name keys first. SQLite keeps CROSS JOIN in this order.
func profileNameSQL(origins, users int) string {
	return `SELECT e.raw FROM objects o CROSS JOIN events e ON e.origin=o.origin AND e.seq=o.seq
		WHERE o.origin IN (` + marks(origins) + `) AND o.object IN (` + marks(users) + `) AND e.kind='name'
		ORDER BY json_extract(e.raw,'$.body.at') DESC,e.origin,e.seq DESC LIMIT 1`
}

// Keep both cursors on the user's index even when SQLite would prefer an
// ordered walk over the entire journal to satisfy ORDER BY n DESC LIMIT 51.
const profileEvents = `events e INDEXED BY user_history`

const profilePreviousSQL = `SELECT raw FROM events INDEXED BY object_history
	WHERE origin=? AND json_extract(raw,'$.body.data.uuid')=? AND seq<?
	AND kind IN ('segment','withdraw','port','unport') AND kind IN (?,?) ORDER BY seq DESC LIMIT 1`

func profileHistorySQL(filter string) string {
	return `SELECT e.n,e.raw,o.seq FROM ` + profileEvents + ` LEFT JOIN objects o ON o.origin=e.origin AND o.seq=e.seq
		WHERE e.n<? AND ` + filter + ` ORDER BY e.n DESC LIMIT 51`
}

func profileCurrentSQL(filter string) string {
	return `SELECT e.n,e.raw FROM ` + profileEvents + ` CROSS JOIN objects o ON o.origin=e.origin AND o.seq=e.seq
		WHERE e.n<? AND ` + filter + ` AND e.kind IN ('segment','port','name') ORDER BY e.n DESC LIMIT 51`
}

func profileOriginsSQL(filter string) string {
	return `SELECT e.origin,max(e.kind IN ('segment','port')) AS contributed FROM ` + profileEvents + `
		WHERE ` + filter + ` GROUP BY e.origin ORDER BY e.origin`
}

func (s *service) profile(ctx context.Context, id string, q url.Values) obj {
	check(publicID.MatchString(id) || id == "PORT")
	before, currentBefore := cursor(q, "before", maxInt), cursor(q, "beforeCurrent", maxInt)
	check(before > 0 && currentBefore > 0)
	db := must(s.readDB())
	tx := must(db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true}))
	defer tx.Rollback()
	query := func(statement string, args ...any) []obj {
		return collect(must(tx.QueryContext(ctx, statement, args...)))
	}
	blocked := s.blocked(tx)
	trusted := []any{s.url}
	for _, p := range query("SELECT url FROM peers WHERE mode='trusted' ORDER BY url") {
		if !blocked[text(p["url"])] {
			trusted = append(trusted, p["url"])
		}
	}
	bindings := query(profileBindingsSQL(len(trusted)), append([]any{id, id, id}, trusted...)...)
	ids := []any{id}
	var native any
	if publicID.MatchString(id) {
		native = account(id)
		ids = append(ids, native)
	}
	for _, b := range bindings {
		ids = append(ids, b["user"], account(text(b["key"])))
	}
	filter := "e.user IN (" + marks(len(ids)) + ")"
	args := append([]any{}, ids...)
	if len(blocked) > 0 {
		filter += " AND e.origin NOT IN (" + marks(len(blocked)) + ")"
		for u := range blocked {
			args = append(args, u)
		}
	}
	activity, contributions := []any{}, []any{}
	for _, r := range query(profileOriginsSQL(filter), args...) {
		activity = append(activity, r["origin"])
		if number(r["contributed"]) != 0 {
			contributions = append(contributions, r["origin"])
		}
	}
	nameArgs := append([]any{}, trusted...)
	for _, user := range ids {
		nameArgs = append(nameArgs, objectID("name", text(user), nil))
	}
	latest := query(profileNameSQL(len(trusted), len(ids)), nameArgs...)
	denied := map[[2]string]bool{}
	for _, r := range query("SELECT user,action FROM denied WHERE user IN ("+marks(len(ids))+")", ids...) {
		denied[[2]string{text(r["user"]), text(r["action"])}] = true
	}
	bans := map[string]bool{}
	allowed := func(b obj) bool {
		id := text(b["user"])
		if _, ok := bans[id]; !ok {
			bans[id] = must(storage.ReadPublic(ctx, s.app, func(ctx context.Context, db storage.ReadQueries) (bool, error) {
				var banned bool
				err := db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM "shadowBannedUsers" WHERE "userID"=$1)`, id).Scan(&banned)
				return banned, err
			}))
		}
		action := "submit"
		if b["kind"] == "name" {
			action = "name"
		}
		return !bans[id] && !denied[[2]string{id, action}]
	}
	var name any
	if len(latest) != 0 {
		b := decode([]byte(text(latest[0]["raw"]))).(obj)["body"].(obj)
		if allowed(b) {
			name = b["data"].(obj)["name"]
		}
	}
	history, current := []obj{}, []obj{}
	rs := query(profileHistorySQL(filter), append([]any{before}, args...)...)
	states := query(profileCurrentSQL(filter), append([]any{currentBefore}, args...)...)
	next := func(list []obj) any {
		if len(list) > 50 {
			return list[49]["n"]
		}
		return nil
	}
	for _, r := range rs[:min(50, len(rs))] {
		e := decode([]byte(text(r["raw"]))).(obj)
		b := e["body"].(obj)
		d := b["data"].(obj)
		k := b["kind"]
		e["cursor"] = r["n"]
		e["allowed"] = allowed(b)
		e["current"] = r["seq"] != nil && (k == "segment" || k == "port" || k == "name")
		if k == "segment" || k == "port" {
			withdraw := "withdraw"
			if k == "port" {
				withdraw = "unport"
			}
			p := query(profilePreviousSQL, b["origin"], d["uuid"], b["seq"], k, withdraw)
			if len(p) != 0 {
				prev := decode([]byte(text(p[0]["raw"]))).(obj)["body"].(obj)
				if prev["kind"] == k && prev["user"] == b["user"] {
					changed := []string{}
					for field, v := range d {
						if v != prev["data"].(obj)[field] {
							changed = append(changed, field)
						}
					}
					sort.Strings(changed)
					e["changed"] = changed
				}
			}
		}
		history = append(history, e)
	}
	for _, r := range states[:min(50, len(states))] {
		b := decode([]byte(text(r["raw"]))).(obj)["body"].(obj)
		if allowed(b) {
			current = append(current, b)
		}
	}
	actions := obj{}
	cats, _ := s.config["categories"].(obj)
	for k, v := range cats {
		c := v.(obj)
		if c["enabled"] == true {
			actions[k] = c["actions"]
		}
	}
	return obj{"id": id, "nativeAccount": native, "bindings": bindings, "activityOrigins": activity, "contributionOrigins": contributions, "username": name, "categoryActions": actions, "current": current, "nextCurrent": next(states), "history": history, "next": next(rs)}
}
