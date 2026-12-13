package federation

import (
	"context"
	"net/url"
	"sort"

	"bsb/goapi/internal/storage"
)

func (s *service) profile(ctx context.Context, id string, q url.Values) obj {
	check(publicID.MatchString(id) || id == "PORT")
	before, currentBefore := cursor(q, "before", maxInt), cursor(q, "beforeCurrent", maxInt)
	check(before > 0 && currentBefore > 0)
	blocked := s.blocked(s.db)
	trusted := []any{s.url}
	for _, p := range peers(s.db) {
		if p["mode"] == "trusted" && !blocked[text(p["url"])] {
			trusted = append(trusted, p["url"])
		}
	}
	bindings := rows(s.db, "SELECT origin,key,user,seq FROM derived_links WHERE (user=? OR key=? OR native=?) AND origin IN ("+marks(len(trusted))+") ORDER BY origin,key LIMIT 128", append([]any{id, id, id}, trusted...)...)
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
	origins := func(extra string) []any {
		out := []any{}
		for _, r := range rows(s.db, "SELECT DISTINCT e.origin FROM events e WHERE "+filter+extra+" ORDER BY e.origin", args...) {
			out = append(out, r["origin"])
		}
		return out
	}
	join := "objects o JOIN events e ON o.origin=e.origin AND o.seq=e.seq"
	latest := first(s.db, "SELECT e.raw FROM "+join+" WHERE "+filter+" AND e.kind='name' AND e.origin IN ("+marks(len(trusted))+") ORDER BY json_extract(e.raw,'$.body.at') DESC,e.origin,e.seq DESC LIMIT 1", append(append([]any{}, args...), trusted...)...)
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
		return !bans[id] && !s.denied(id, action)
	}
	var name any
	if latest != nil {
		b := decode([]byte(text(latest["raw"]))).(obj)["body"].(obj)
		if allowed(b) {
			name = b["data"].(obj)["name"]
		}
	}
	history, current := []obj{}, []obj{}
	rs := rows(s.db, "SELECT e.n,e.raw,o.seq FROM events e LEFT JOIN objects o ON o.origin=e.origin AND o.seq=e.seq WHERE e.n<? AND "+filter+" ORDER BY e.n DESC LIMIT 51", append([]any{before}, args...)...)
	states := rows(s.db, "SELECT e.n,e.raw FROM "+join+" WHERE e.n<? AND "+filter+" AND e.kind IN ('segment','port','name') ORDER BY e.n DESC LIMIT 51", append([]any{currentBefore}, args...)...)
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
			p := first(s.db, `SELECT raw FROM events WHERE origin=? AND json_extract(raw,'$.body.data.uuid')=? AND seq<? AND kind IN ('segment','withdraw','port','unport') AND kind IN (?,?) ORDER BY seq DESC LIMIT 1`, b["origin"], d["uuid"], b["seq"], k, withdraw)
			if p != nil {
				prev := decode([]byte(text(p["raw"]))).(obj)["body"].(obj)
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
	return obj{"id": id, "nativeAccount": native, "bindings": bindings, "activityOrigins": origins(""), "contributionOrigins": origins(" AND e.kind IN ('segment','port')"), "username": name, "categoryActions": actions, "current": current, "nextCurrent": next(states), "history": history, "next": next(rs)}
}
