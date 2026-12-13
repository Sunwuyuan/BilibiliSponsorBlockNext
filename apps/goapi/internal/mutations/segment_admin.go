package mutations

import (
	"context"
	"database/sql"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"bsb/goapi/internal/cache"
)

func (h handlers) requireVIP(w http.ResponseWriter, ctx context.Context, id, denied string) bool {
	if h.db == nil {
		status(w, 500)
		return false
	}
	var vip bool
	if err := h.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM "vipUsers" WHERE "userID"=$1)`, publicID(id)).Scan(&vip); err != nil {
		status(w, 500)
		return false
	}
	if !vip {
		if denied == "" {
			status(w, 403)
		} else {
			reply(w, 403, map[string]string{"message": denied})
		}
		return false
	}
	return true
}
func (h handlers) clearCache(w http.ResponseWriter, r *http.Request, _ map[string]any) {
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		status(w, 400)
		return
	}
	var invalid []string
	for _, k := range []string{"videoID", "userID"} {
		if len(q[k]) != 1 {
			invalid = append(invalid, k)
		}
	}
	if len(invalid) > 0 {
		message(w, 400, "No valid "+strings.Join(invalid, ", ")+" field(s) provided")
		return
	}
	ctx := r.Context()
	if !h.requireVIP(w, ctx, q.Get("userID"), "Not a VIP") {
		return
	}
	video := q.Get("videoID")
	h.invalidate(ctx, cache.SegmentTarget{VideoID: video})
	reply(w, 200, map[string]string{"message": "Cache cleared on video " + video})
}

const vipAction = "Must be a VIP to perform this action."

func (h handlers) purge(w http.ResponseWriter, r *http.Request, body map[string]any) {
	video, actor := text(body, "videoID"), text(body, "userID")
	if video == "" || actor == "" || (body["service"] != nil && body["service"] != "YouTube") {
		status(w, 400)
		return
	}
	ctx := r.Context()
	if !h.requireVIP(w, ctx, actor, vipAction) {
		return
	}
	_, err := h.db.ExecContext(ctx, `UPDATE "sponsorTimes" SET hidden=1 WHERE "videoID"=$1 AND service='YouTube'`, video)
	if err != nil {
		status(w, 500)
		return
	}
	h.invalidate(ctx, cache.SegmentTarget{VideoID: video})
	status(w, 200)
}

var decimal = regexp.MustCompile(`^-?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)$`)
var cidFormat = regexp.MustCompile(`^[1-9][0-9]*$`)

func finite(v any) (float64, bool) {
	var n float64
	switch value := v.(type) {
	case float64:
		n = value
	case string:
		if !decimal.MatchString(value) {
			return 0, false
		}
		var err error
		n, err = strconv.ParseFloat(value, 64)
		if err != nil {
			return 0, false
		}
	default:
		return 0, false
	}
	return n, !math.IsInf(n, 0) && !math.IsNaN(n)
}
func (h handlers) shift(w http.ResponseWriter, r *http.Request, body map[string]any) {
	video, actor := text(body, "videoID"), text(body, "userID")
	start, okStart := finite(body["startTime"])
	end, okEnd := finite(body["endTime"])
	cid := text(body, "cid")
	_, hasCID := body["cid"]
	if video == "" || actor == "" || !okStart || !okEnd || start < 0 || end <= start || (hasCID && !cidFormat.MatchString(cid)) {
		reply(w, 400, map[string]string{"message": "Bad Format"})
		return
	}
	ctx := r.Context()
	if !h.requireVIP(w, ctx, actor, vipAction) {
		return
	}
	tx, err := h.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelSerializable})
	if err != nil {
		status(w, 500)
		return
	}
	defer tx.Rollback()
	if !hasCID {
		rows, err := tx.QueryContext(ctx, `SELECT DISTINCT cid FROM "sponsorTimes" WHERE "videoID"=$1 AND service='YouTube' LIMIT 2`, video)
		if err != nil {
			status(w, 500)
			return
		}
		count := 0
		for rows.Next() {
			if err = rows.Scan(&cid); err != nil {
				break
			}
			count++
		}
		rows.Close()
		if err != nil || rows.Err() != nil {
			status(w, 500)
			return
		}
		if count == 0 {
			status(w, 200)
			return
		}
		if count > 1 {
			reply(w, 400, map[string]string{"message": "cid is required for a multi-part video"})
			return
		}
	}
	const removed = `"startTime">=cut.lo AND "endTime"<=cut.hi`
	_, err = tx.ExecContext(ctx, fmt.Sprintf(`WITH cut(lo,hi,duration) AS (VALUES (CAST($1 AS DOUBLE PRECISION),CAST($2 AS DOUBLE PRECISION),CAST($3 AS DOUBLE PRECISION))) UPDATE "sponsorTimes" SET votes=CASE WHEN %[1]s THEN -2 ELSE votes END,
 "startTime"=CASE WHEN %[1]s THEN "startTime" WHEN "startTime">=cut.hi THEN "startTime"-cut.duration WHEN "startTime">cut.lo THEN cut.lo ELSE "startTime" END,
 "endTime"=CASE WHEN %[1]s THEN "endTime" WHEN "endTime">cut.hi THEN "endTime"-cut.duration ELSE cut.lo END FROM cut WHERE "videoID"=$4 AND service='YouTube' AND cid=$5 AND "endTime">cut.lo AND "startTime"<"endTime"`, removed), start, end, end-start, video, cid)
	if err != nil || tx.Commit() != nil {
		status(w, 500)
		return
	}
	h.invalidate(ctx, cache.SegmentTarget{VideoID: video, CID: cid})
	status(w, 200)
}
