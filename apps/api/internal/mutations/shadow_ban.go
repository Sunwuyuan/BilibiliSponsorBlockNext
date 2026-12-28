package mutations

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"bsb/goapi/internal/cache"
)

var validCategory = regexp.MustCompile(`^[a-z_|-]*$`)

func (h handlers) banCategories(q url.Values) ([]string, bool) {
	var candidates []any
	if plural := q.Get("categories"); plural != "" {
		if len(q["categories"]) != 1 || json.Unmarshal([]byte(plural), &candidates) != nil || candidates == nil {
			return nil, false
		}
	} else if len(q["category"]) > 0 && q.Get("category") != "" {
		for _, c := range q["category"] {
			candidates = append(candidates, c)
		}
	} else {
		defs, _ := h.config["categories"].(map[string]any)
		for name, value := range defs {
			d, _ := value.(map[string]any)
			if d["enabled"] == true {
				candidates = append(candidates, name)
			}
		}
	}
	var categories []string
	for _, v := range candidates {
		if name, ok := v.(string); ok && validCategory.MatchString(name) {
			categories = append(categories, name)
		}
	}
	return categories, true
}
func (h handlers) shadowBan(w http.ResponseWriter, r *http.Request, _ map[string]any) {
	q, err := url.ParseQuery(r.URL.RawQuery)
	target, admin := q.Get("userID"), q.Get("adminUserID")
	kind := 1
	if q.Has("type") {
		kind = featureID(q.Get("type"))
	}
	enabled := !q.Has("enabled") || q.Get("enabled") == "true"
	changeOld := q.Get("unHideOldSubmissions") != "false"
	categories, valid := h.banCategories(q)
	if err != nil || target == "" || admin == "" || len(q["userID"]) != 1 || len(q["adminUserID"]) != 1 || kind <= 0 || !valid {
		status(w, 400)
		return
	}
	ctx := r.Context()
	if !h.requireVIP(w, ctx, admin, "") {
		return
	}
	tx, err := h.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelSerializable})
	if err != nil {
		status(w, 500)
		return
	}
	defer tx.Rollback()
	var exists bool
	if err = tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM "shadowBannedUsers" WHERE "userID"=$1)`, target).Scan(&exists); err != nil {
		status(w, 500)
		return
	}
	switch {
	case enabled && !exists:
		_, err = tx.ExecContext(ctx, `INSERT INTO "shadowBannedUsers" ("userID") VALUES ($1)`, target)
	case enabled && exists && !changeOld:
		status(w, 409)
		return
	case !enabled && !exists:
		status(w, 400)
		return
	case !enabled:
		kind = 0
		_, err = tx.ExecContext(ctx, `DELETE FROM "shadowBannedUsers" WHERE "userID"=$1`, target)
	}
	if err != nil {
		status(w, 500)
		return
	}
	var affected []cache.SegmentTarget
	if changeOld {
		if len(categories) > 0 {
			args := []any{kind, target}
			marks := make([]string, 0, len(categories))
			for _, c := range categories {
				args = append(args, c)
				marks = append(marks, "$"+strconv.Itoa(len(args)))
			}
			_, err = tx.ExecContext(ctx, `UPDATE "sponsorTimes" SET "shadowHidden"=$1 WHERE "userID"=$2 AND category IN (`+strings.Join(marks, ",")+`) AND NOT EXISTS(SELECT 1 FROM "lockCategories" WHERE "sponsorTimes"."videoID"="lockCategories"."videoID" AND "sponsorTimes".service="lockCategories".service AND "sponsorTimes".category="lockCategories".category)`, args...)
			if err != nil {
				status(w, 500)
				return
			}
		}
		rows, err := tx.QueryContext(ctx, `SELECT DISTINCT "videoID","hashedVideoID",service FROM "sponsorTimes" WHERE "userID"=$1`, target)
		if err != nil {
			status(w, 500)
			return
		}
		for rows.Next() {
			v := cache.SegmentTarget{ReputationUserID: target}
			var hash sql.NullString
			if err = rows.Scan(&v.VideoID, &hash, &v.Service); err != nil {
				break
			}
			v.HashedVideoID = hash.String
			affected = append(affected, v)
		}
		rows.Close()
		if err != nil || rows.Err() != nil {
			status(w, 500)
			return
		}
	}
	if tx.Commit() != nil {
		status(w, 500)
		return
	}
	for _, video := range affected {
		h.invalidate(ctx, video)
	}
	status(w, 200)
}
