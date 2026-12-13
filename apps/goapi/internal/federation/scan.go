package federation

import (
	"database/sql"
	_ "embed"
	"fmt"
	"strconv"
	"strings"
)

//go:embed capture.sql
var captureSQL string

func (s *service) capture() {
	if !s.captured {
		transact(s.ctx, s.app, func(tx *sql.Tx) {
			must(tx.ExecContext(s.ctx, "SET LOCAL lock_timeout='2s'"))
			must(tx.ExecContext(s.ctx, captureSQL))
		})
		s.captured = true
	}
	changes := collect(must(s.app.QueryContext(s.ctx, "SELECT id,actor,kind,payload FROM public.bsb_federation_changes ORDER BY id LIMIT 256")))
	if len(changes) == 0 {
		return
	}
	transaction(s.db, func(tx *sql.Tx) {
		for _, r := range changes {
			user := text(r["actor"])
			if user != "PORT" && !publicID.MatchString(user) {
				continue
			}
			if must(exec(tx, "INSERT OR IGNORE INTO applied_changes VALUES(?)", r["id"]).RowsAffected()) == 1 {
				s.observe(tx, text(r["kind"]), user, decode([]byte(text(r["payload"]))).(obj))
			}
		}
	})
	transact(s.ctx, s.app, func(tx *sql.Tx) {
		for _, r := range changes {
			must(tx.ExecContext(s.ctx, "DELETE FROM public.bsb_federation_changes WHERE id=$1", r["id"]))
		}
	})
	transaction(s.db, func(tx *sql.Tx) {
		for _, r := range changes {
			exec(tx, "DELETE FROM applied_changes WHERE id=?", r["id"])
		}
	})
}
func (s *service) scanStep() {
	s.locked(func() {
		err := attempt(s.scan)
		if err != nil {
			set(s.db, "scanError", "public data scan failed")
		} else if setting(s.db, "scanError") != nil {
			set(s.db, "scanError", "")
		}
	})
}

// lib/pq returns NUMERIC as bytes, which collect normalizes to text. Only
// convert database values here. Signed JSON fields still require numbers.
func scanInteger(value any) int64 {
	if raw, ok := value.(string); ok {
		return number(must(strconv.ParseFloat(raw, 64)))
	}
	return number(value)
}

func (s *service) scan() {
	if s.pg && s.config["readOnly"] != true && s.config["mode"] != "mirror" {
		s.capture()
	}
	for _, source := range []struct {
		cursor, kind, query, last string
		size                      int
	}{
		{"segmentsCursor", "segment", `SELECT "UUID" AS uuid,"userID" AS actor,"videoID" AS video,coalesce(cid,'') AS cid,"startTime" AS start,"endTime" AS finish,category,"actionType" AS action,votes,hidden,"shadowHidden" AS shadow FROM "sponsorTimes" WHERE "UUID">$1 ORDER BY "UUID" LIMIT 256`, "uuid", 256},
		{"portsCursor", "port", `SELECT "UUID" AS uuid,"userID" AS actor,"bvID" AS video,"ytbID" AS youtube,coalesce(cid,'') AS cid,votes,hidden FROM "portVideo" WHERE "UUID">$1 ORDER BY "UUID" LIMIT 256`, "uuid", 256},
		{"namesCursor", "name", `SELECT "userID" AS actor,"userName" AS name FROM "userNames" WHERE "userID">$1 ORDER BY "userID" LIMIT 96`, "actor", 96},
	} {
		query := source.query
		if s.pg {
			query = strings.Replace(query, ` FROM "`, ` FROM public."`, 1)
		}
		batch := collect(must(s.app.QueryContext(s.ctx, query, text(setting(s.db, source.cursor)))))
		transaction(s.db, func(tx *sql.Tx) {
			for _, r := range batch {
				user := text(r["actor"])
				if !publicID.MatchString(user) && !(user == "PORT" && source.kind == "segment") {
					continue
				}
				if source.kind == "name" {
					if bounded(r["name"], 128) {
						s.observe(tx, "name", user, obj{"name": r["name"]})
					}
					continue
				}
				id := text(r["uuid"])
				if !uuid.MatchString(id) {
					continue
				}
				d := obj{"uuid": id}
				votes := scanInteger(r["votes"])
				if scanInteger(r["hidden"]) != 0 || votes <= -2 || source.kind == "segment" && scanInteger(r["shadow"]) != 0 {
					kind := "withdraw"
					if source.kind == "port" {
						kind = "unport"
					}
					s.observe(tx, kind, user, d)
					continue
				}
				d["video"] = r["video"]
				d["cid"] = fmt.Sprint(r["cid"])
				d["votes"] = votes
				if source.kind == "segment" {
					d["category"] = r["category"]
					d["action"] = r["action"]
					start, e1 := strconv.ParseFloat(fmt.Sprint(r["start"]), 64)
					end, e2 := strconv.ParseFloat(fmt.Sprint(r["finish"]), 64)
					if e1 != nil || e2 != nil {
						continue
					}
					d["start"], d["end"] = start, end
				} else {
					if !video.MatchString(text(d["video"])) || !youtube.MatchString(text(r["youtube"])) || !cid.MatchString(text(d["cid"])) {
						continue
					}
					d["youtube"] = r["youtube"]
				}
				s.observe(tx, source.kind, user, d)
			}
			cursor := ""
			if len(batch) == source.size {
				cursor = text(batch[len(batch)-1][source.last])
			}
			set(tx, source.cursor, cursor)
		})
		if !s.pg || s.config["readOnly"] == true || s.config["mode"] == "mirror" {
			s.reconcileMissing(source.kind)
		}
	}
}

// Scan-only nodes cannot see physical deletes in a forward table scan. Check
// one page of current objects against the source before appending withdrawals.
func (s *service) reconcileMissing(kind string) {
	table, column, op := `"sponsorTimes"`, `"UUID"`, "withdraw"
	switch kind {
	case "port":
		table, op = `"portVideo"`, "unport"
	case "name":
		table, column, op = `"userNames"`, `"userID"`, "name"
	}
	if s.pg {
		table = "public." + table
	}
	prefix := kind + "/"
	key := "missingCursor:" + kind
	cursor := max(prefix, text(setting(s.db, key)))
	page := rows(s.db, `SELECT o.object,o.user FROM objects o JOIN events e ON e.origin=o.origin AND e.seq=o.seq
	 WHERE o.origin=? AND o.object>? AND o.object<? AND e.kind=? AND (e.kind!='name' OR json_extract(e.raw,'$.body.data.name')!='') ORDER BY o.object LIMIT 256`, s.url, cursor, kind+"0", kind)
	if len(page) == 0 {
		set(s.db, key, "")
		return
	}
	var ids []any
	var marks []string
	for i, r := range page {
		ids = append(ids, strings.TrimPrefix(text(r["object"]), prefix))
		marks = append(marks, fmt.Sprintf("$%d", i+1))
	}
	present := map[string]bool{}
	query := "SELECT " + column + " AS id FROM " + table + " WHERE " + column + " IN (" + strings.Join(marks, ",") + ")"
	for _, r := range collect(must(s.app.QueryContext(s.ctx, query, ids...))) {
		present[text(r["id"])] = true
	}
	transaction(s.db, func(tx *sql.Tx) {
		for i, r := range page {
			if present[text(ids[i])] {
				continue
			}
			d := obj{"uuid": ids[i]}
			if kind == "name" {
				d = obj{"name": ""}
			}
			s.observe(tx, op, text(r["user"]), d)
		}
		next := ""
		if len(page) == 256 {
			next = text(page[len(page)-1]["object"])
		}
		set(tx, key, next)
	})
}
