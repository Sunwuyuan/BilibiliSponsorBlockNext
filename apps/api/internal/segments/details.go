package segments

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"regexp"
	"unicode/utf16"

	"bsb/goapi/internal/federation"
)

func (a api) chapters(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	for name, limit := range map[string]int{"channelID": 128, "description": 512} {
		if len(q[name]) != 1 || q.Get(name) == "" || len(utf16.Encode([]rune(q.Get(name)))) > limit {
			fail(w, 400, "Bad Request")
			return
		}
	}
	if !a.postgres {
		fail(w, 501, "Not Implemented")
		return
	}
	rows, err := a.db.QueryContext(r.Context(), `SELECT s.description FROM "sponsorTimes" s WHERE s."actionType"='chapter' AND s.description<>'' AND s.hidden=0 AND s."shadowHidden"=0 AND (s.locked=1 OR s.votes>=0) AND EXISTS (SELECT 1 FROM "videoInfo" v WHERE v."channelID"=$1 AND v."videoID"=s."videoID" AND v.cid=s.cid) GROUP BY s.description ORDER BY similarity(s.description,$2) DESC,sum(s.votes) DESC,s.description LIMIT 5`, q.Get("channelID"), q.Get("description"))
	if err != nil {
		fail(w, 500, "Internal Server Error")
		return
	}
	defer rows.Close()
	var items []map[string]string
	for rows.Next() {
		var s string
		if rows.Scan(&s) != nil {
			fail(w, 500, "Internal Server Error")
			return
		}
		items = append(items, map[string]string{"description": s})
	}
	if rows.Err() != nil {
		fail(w, 500, "Internal Server Error")
		return
	}
	if len(items) == 0 {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(404)
		w.Write([]byte("[]"))
		return
	}
	list(w, r, items, false)
}

var uuidPattern = regexp.MustCompile(`^(?:[a-f0-9]{64,65}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$`)

func (a api) info(w http.ResponseWriter, r *http.Request) {
	q := listQuery(r.URL)
	if !known(q, "UUID UUIDs page pageSize") {
		fail(w, 400, "Unknown query parameter.")
		return
	}
	ids := q["UUID"]
	if len(q["UUIDs"]) != 0 {
		var values []any
		if json.Unmarshal([]byte(q.Get("UUIDs")), &values) != nil {
			fail(w, 400, "UUIDs parameter does not match format requirements.")
			return
		}
		ids = nil
		for _, v := range values {
			id, _ := v.(string)
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		fail(w, 400, "UUIDs parameter does not match format requirements.")
		return
	}
	seen := map[string]bool{}
	var out []map[string]any
	for _, id := range ids {
		if seen[id] {
			continue
		}
		if len(seen) == 10 {
			break
		}
		seen[id] = true
		if !uuidPattern.MatchString(id) {
			continue
		}
		row, err := a.segmentByID(r, id)
		if err != nil {
			fail(w, 500, "Internal Server Error")
			return
		}
		if row == nil && len(out) == 0 {
			break
		}
		out = append(out, row)
	}
	if len(out) == 0 {
		fail(w, 400, "Bad Request")
		return
	}
	list(w, r, out, false)
}

func (a api) segmentByID(r *http.Request, id string) (map[string]any, error) {
	rows, err := a.db.QueryContext(r.Context(), `SELECT * FROM "sponsorTimes" WHERE "UUID"=$1`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	if !rows.Next() {
		if err := rows.Err(); err != nil {
			return nil, err
		}
		seg, err := federation.SegmentByUUID(r.Context(), a.mux, id)
		if err != nil || seg == nil {
			return nil, err
		}
		var views int64
		if seg.Views != nil {
			views = *seg.Views
		}
		return map[string]any{
			"videoID":        seg.Video,
			"cid":            seg.CID,
			"startTime":      seg.Start,
			"endTime":        seg.End,
			"votes":          seg.Votes,
			"locked":         0,
			"incorrectVotes": 1,
			"UUID":           seg.UUID,
			"userID":         seg.User,
			"timeSubmitted":  seg.SubmittedAt,
			"views":          views,
			"category":       seg.Category,
			"service":        service,
			"actionType":     seg.Action,
			"videoDuration":  seg.Duration,
			"hidden":         0,
			"reputation":     0,
			"shadowHidden":   0,
			"hashedVideoID":  seg.VideoHash,
			"userAgent":      "",
			"description":    "",
			"ytbID":          nil,
			"ytbSegmentUUID": nil,
			"portUUID":       nil,
		}, nil
	}
	return scanMap(rows)
}

// lib/pq returns NUMERIC values as text bytes. Preserve their JSON number type.
func scanMap(rows *sql.Rows) (map[string]any, error) {
	types, err := rows.ColumnTypes()
	if err != nil {
		return nil, err
	}
	values := make([]any, len(types))
	dest := make([]any, len(types))
	for i := range dest {
		dest[i] = &values[i]
	}
	if err = rows.Scan(dest...); err != nil {
		return nil, err
	}
	out := make(map[string]any, len(types))
	for i, col := range types {
		v := values[i]
		if b, ok := v.([]byte); ok {
			if col.DatabaseTypeName() == "NUMERIC" {
				v = json.Number(b)
			} else {
				v = string(b)
			}
		}
		out[col.Name()] = v
	}
	return out, nil
}
