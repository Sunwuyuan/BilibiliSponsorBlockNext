package votes

import (
	"database/sql"
	"errors"
	"math"
	"time"
)

func (h *service) categories() []string {
	defs, _ := h.cfg["categories"].(object)
	var names []string
	for name, entry := range defs {
		def, _ := entry.(object)
		if def["enabled"] == true {
			names = append(names, name)
		}
	}
	return names
}
func (h *service) supports(category, action string) bool {
	defs, _ := h.cfg["categories"].(object)
	def, _ := defs[category].(object)
	if def["enabled"] != true {
		return false
	}
	actions, _ := def["actions"].([]any)
	for _, a := range actions {
		if a == action {
			return true
		}
	}
	return false
}
func (t voteTx) categoryVote(b ballot, s segment) (result, bool, error) {
	var old string
	err := t.row(`SELECT category FROM `+t.private+`"categoryVotes" WHERE "UUID"=$1 AND "userID"=$2 GROUP BY category LIMIT 1`, b.id, b.actor).Scan(&old)
	exists := err == nil
	if !exists && !errors.Is(err, sql.ErrNoRows) {
		return result{}, false, err
	}
	if old == b.category {
		return ok, false, nil
	}
	if !t.supports(b.category, s.action) || s.action == "full" {
		return result{400, "Not allowed to change to " + b.category + " when for segment of type " + s.action}, false, nil
	}
	if !b.vip {
		if s.locked != 0 {
			return ok, false, nil
		}
		locked, err := t.exists(`SELECT 1 FROM "lockCategories" WHERE "videoID"=$1 AND service=$2 AND category=$3`, s.video, s.service, b.category)
		if err != nil || locked {
			return ok, false, err
		}
	}
	amount := 1
	if b.vip || b.temp {
		amount = 500
	}
	var next int
	err = t.row(`UPDATE "categoryVotes" SET votes=votes+$1 WHERE "UUID"=$2 AND category=$3 RETURNING votes`, amount, b.id, b.category).Scan(&next)
	if errors.Is(err, sql.ErrNoRows) {
		next = amount
		err = t.exec(`INSERT INTO "categoryVotes" ("UUID",category,votes) VALUES ($1,$2,$3)`, b.id, b.category, amount)
	}
	if err != nil {
		return result{}, false, err
	}
	now := time.Now().UnixMilli()
	insert := `INSERT INTO ` + t.private + `"categoryVotes" ("UUID","userID","hashedIP",category,"timeSubmitted") VALUES ($1,$2,$3,$4,$5)`
	if exists {
		err = t.exec(`UPDATE "categoryVotes" SET votes=votes-$1 WHERE "UUID"=$2 AND category=$3`, amount, b.id, old)
		if err == nil {
			err = t.exec(`UPDATE `+t.private+`"categoryVotes" SET category=$1,"timeSubmitted"=$2,"hashedIP"=$3 WHERE "UUID"=$4 AND "userID"=$5`, b.category, now, b.ip, b.id, b.actor)
		}
	} else {
		err = t.exec(insert, b.id, b.actor, b.ip, b.category, now)
	}
	if err != nil {
		return result{}, false, err
	}
	var current int
	err = t.row(`SELECT votes FROM "categoryVotes" WHERE "UUID"=$1 AND category=$2`, b.id, s.category).Scan(&current)
	if errors.Is(err, sql.ErrNoRows) {
		vip, err := t.vip(s.owner)
		if err != nil {
			return result{}, false, err
		}
		current = 1
		if vip {
			current = 10000
		}
		if err = t.exec(`INSERT INTO "categoryVotes" ("UUID",category,votes) VALUES ($1,$2,$3)`, b.id, s.category, current); err != nil {
			return result{}, false, err
		}
		if err = t.exec(insert, b.id, s.owner, "unknown", s.category, s.submitted); err != nil {
			return result{}, false, err
		}
	} else if err != nil {
		return result{}, false, err
	}
	if b.vip || b.temp || b.own || float64(next-current) >= math.Max(2, math.Ceil(float64(s.score)/2)) {
		if err = t.exec(`UPDATE "sponsorTimes" SET category=$1 WHERE "UUID"=$2`, b.category, b.id); err != nil {
			return result{}, false, err
		}
	}
	return ok, true, nil
}
