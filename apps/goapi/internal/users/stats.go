package users

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"bsb/goapi/internal/federation"
	"bsb/goapi/internal/storage"
)

type totals struct {
	Minutes  float64 `json:"minutesSaved"`
	Segments int64   `json:"segmentCount"`
}

func (a api) excludedShadow(ctx context.Context, id string) (int, error) {
	banned, err := replicaValue[bool](ctx, a, bannedQuery, id)
	if banned {
		return 2, err
	}
	return 1, err
}

const summarySQL = `SELECT COALESCE(SUM(CASE WHEN "shadowHidden"=1 THEN 0 ELSE ` + minutes + ` END),0),COUNT(*)`
const summaryFilter = ` FROM "sponsorTimes" WHERE "userID"=? AND "votes">-2 AND "shadowHidden"!=?`

func (a api) remoteOnlyUserSegments(ctx context.Context, id string) []federation.SharedSegment {
	_, allIDs := federation.EquivalentUsers(ctx, a.mux, id)
	remote, err := federation.UserSegments(ctx, a.mux, allIDs)
	if err != nil || len(remote) == 0 {
		return nil
	}
	present := map[string]bool{}
	for start := 0; start < len(remote); start += 128 {
		batch := remote[start:min(len(remote), start+128)]
		args := make([]any, len(batch))
		marks := make([]string, len(batch))
		for i, seg := range batch {
			args[i] = seg.UUID
			marks[i] = "?"
		}
		rows, qErr := a.db.QueryContext(ctx, a.bind(`SELECT "UUID" FROM "sponsorTimes" WHERE "UUID" IN (`+strings.Join(marks, ",")+`)`), args...)
		if qErr != nil {
			continue
		}
		for rows.Next() {
			var u string
			if rows.Scan(&u) == nil {
				present[u] = true
			}
		}
		rows.Close()
	}
	var out []federation.SharedSegment
	for _, seg := range remote {
		if !present[seg.UUID] {
			out = append(out, seg)
		}
	}
	return out
}

func (a api) infoSummary(ctx context.Context, id string) (totals, error) {
	excluded, err := a.excludedShadow(ctx, id)
	if err != nil {
		return totals{}, err
	}
	res, err := storage.ReadPublic(ctx, a.db, func(ctx context.Context, db storage.ReadQueries) (totals, error) {
		var result totals
		err := db.QueryRowContext(ctx, a.bind(summarySQL+summaryFilter), a.reward, a.reward, id, excluded).Scan(&result.Minutes, &result.Segments)
		return result, err
	})
	if err != nil {
		return res, err
	}
	res.Segments += int64(len(a.remoteOnlyUserSegments(ctx, id)))
	return res, nil
}

func (a api) summary(ctx context.Context, id string, categories, actions map[string]int64) (totals, error) {
	var result totals
	// Banned users can see their shadow-hidden submissions, which earn zero minutes.
	excluded, err := a.excludedShadow(ctx, id)
	if err != nil {
		return result, err
	}
	query := summarySQL
	var group []string
	if categories != nil {
		group = append(group, `"category"`)
	}
	if actions != nil {
		group = append(group, `"actionType"`)
	}
	columns := strings.Join(group, ",")
	if columns != "" {
		query += "," + columns
	}
	query += summaryFilter
	if columns != "" {
		query += ` GROUP BY ` + columns
	}
	rows, err := a.db.QueryContext(ctx, a.bind(query), a.reward, a.reward, id, excluded)
	if err != nil {
		return result, err
	}
	defer rows.Close()
	for rows.Next() {
		var row totals
		var category, action sql.NullString
		dest := []any{&row.Minutes, &row.Segments}
		if categories != nil {
			dest = append(dest, &category)
		}
		if actions != nil {
			dest = append(dest, &action)
		}
		if err := rows.Scan(dest...); err != nil {
			return result, err
		}
		result.Minutes += row.Minutes
		result.Segments += row.Segments
		if _, ok := categories[category.String]; ok {
			categories[category.String] += row.Segments
		}
		if _, ok := actions[action.String]; ok {
			actions[action.String] += row.Segments
		}
	}
	if err := rows.Err(); err != nil {
		return result, err
	}
	for _, seg := range a.remoteOnlyUserSegments(ctx, id) {
		result.Segments++
		if _, ok := categories[seg.Category]; ok {
			categories[seg.Category]++
		}
		if _, ok := actions[seg.Action]; ok {
			actions[seg.Action]++
		}
	}
	return result, nil
}

func (a api) stats(w http.ResponseWriter, r *http.Request) {
	id, ok := publicID(r)
	if !ok {
		invalid(w, "Invalid userID or publicUserID parameter")
		return
	}
	q := r.URL.Query()
	out := map[string]any{"userID": id}
	var categories, actions map[string]int64
	if q.Get("fetchCategoryStats") == "true" {
		categories = map[string]int64{}
		for name := range a.categories {
			categories[name] = 0
		}
		out["categoryCount"] = categories
	}
	if q.Get("fetchActionTypeStats") == "true" {
		actions = map[string]int64{"skip": 0, "mute": 0, "full": 0, "poi": 0}
		out["actionTypeCount"] = actions
	}
	sum, err := a.summary(r.Context(), id, categories, actions)
	if err != nil {
		status(w, 500)
		return
	}
	out["overallStats"] = sum
	out["userName"], err = a.name(r.Context(), id)
	if err != nil {
		status(w, 500)
		return
	}
	reply(w, out)
}

const visible = `"votes">-2 AND "shadowHidden"!=1`
const ignored = `("votes"<=-2 OR "shadowHidden"=1)`

var infoQueries = map[string]string{
	"ignoredSegmentCount":  `SELECT COUNT(*) FROM "sponsorTimes" WHERE "userID"=? AND ` + ignored,
	"viewCount":            `SELECT COALESCE(SUM("views"),0) FROM "sponsorTimes" WHERE "userID"=? AND ` + visible,
	"ignoredViewCount":     `SELECT COALESCE(SUM("views"),0) FROM "sponsorTimes" WHERE "userID"=? AND ` + ignored,
	"warnings":             `SELECT COUNT(*) FROM "warnings" WHERE "userID"=? AND "enabled"=1 AND "type"=0`,
	"warningReason":        `SELECT reason FROM "warnings" WHERE "userID"=? AND "enabled"=1 AND "type"=0 ORDER BY "issueTime" DESC LIMIT 1`,
	"deArrowWarningReason": `SELECT reason FROM "warnings" WHERE "userID"=? AND "enabled"=1 AND "type"=1 LIMIT 1`,
	"lastSegmentID":        `SELECT "UUID" FROM "sponsorTimes" WHERE "userID"=? ORDER BY "timeSubmitted" DESC LIMIT 1`,
	"banned":               bannedQuery, "vip": vipQuery,
}

var defaults = strings.Fields("userID userName minutesSaved segmentCount ignoredSegmentCount viewCount ignoredViewCount warnings warningReason reputation vip lastSegmentID")

// Express parses repeated keys, Axios brackets, and numeric indices into arrays.
// userInfo only selects string elements. An object or an array with no valid
// strings is still an explicit selection, so it must not trigger the defaults.
func infoProperties(q url.Values) []string {
	plain := q["value"]
	props := append([]string{}, plain...)
	selected := len(plain) > 1 || q.Get("value") != ""
	for key, items := range q {
		if !strings.HasPrefix(key, "value[") || !strings.HasSuffix(key, "]") {
			continue
		}
		selected = true
		path := strings.TrimPrefix(key, "value")
		for strings.HasPrefix(path, "[]") {
			path = path[2:]
		}
		if path == "" {
			props = append(props, items...)
			continue
		}
		if path[0] != '[' {
			continue
		}
		index, nested, _ := strings.Cut(path[1:], "]")
		if index == "" {
			continue
		} // Nested array or object element.
		n, err := strconv.Atoi(index)
		// Express 4 configures qs with arrayLimit 1000. Named keys and
		// out-of-range indices turn the entire property into an object.
		if err != nil || n < 0 || n >= 1000 || strconv.Itoa(n) != index {
			return []string{}
		}
		if nested == "" && len(items) == 1 {
			props = append(props, items[0])
		}
	}
	if !selected {
		return defaults
	}
	return props
}

func (a api) info(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	var props []string
	if raw := q.Get("values"); raw != "" {
		var parsed any
		if json.Unmarshal([]byte(raw), &parsed) != nil {
			invalid(w, "Invalid values JSON")
			return
		}
		list, ok := parsed.([]any)
		if !ok {
			invalid(w, "Invalid values")
			return
		}
		props = nil
		for _, v := range list {
			if s, ok := v.(string); ok {
				props = append(props, s)
			}
		}
	} else {
		props = infoProperties(q)
	}
	id, hasID := publicID(r)
	out := map[string]any{}
	ctx := r.Context()
	for _, prop := range props {
		if _, done := out[prop]; done {
			continue
		}
		var v any
		var err error
		switch prop {
		case "userID":
			v = id
		case "permissions":
			p := map[string]bool{}
			for category, enabled := range a.categories {
				if enabled {
					p[category] = true
				}
			}
			v = p
		case "titleSubmissionCount", "thumbnailSubmissionCount":
			v = ""
		case "userName", "minutesSaved", "segmentCount", "reputation":
		default:
			if infoQueries[prop] == "" {
				continue
			}
		}
		if !hasID {
			invalid(w, "Invalid userID or publicUserID parameter")
			return
		}
		switch prop {
		case "userName":
			v, err = a.name(ctx, id)
		case "minutesSaved", "segmentCount":
			var sum totals
			sum, err = a.infoSummary(ctx, id)
			out["minutesSaved"] = sum.Minutes
			out["segmentCount"] = sum.Segments
			v = out[prop]
		case "reputation":
			v, err = a.reputation(ctx, id)
		case "banned":
			v, err = replicaValue[bool](ctx, a, bannedQuery, id)
		case "vip":
			var flag bool
			err = a.row(ctx, infoQueries[prop], id).Scan(&flag)
			v = flag
		case "lastSegmentID", "warningReason", "deArrowWarningReason":
			var s sql.NullString
			s, err = replicaValue[sql.NullString](ctx, a, infoQueries[prop], id)
			if err == sql.ErrNoRows {
				err = nil
			}
			if s.Valid {
				v = s.String
			} else if prop == "lastSegmentID" {
				var best string
				var bestAt int64 = -1
				for _, seg := range a.remoteOnlyUserSegments(ctx, id) {
					if seg.SubmittedAt > bestAt {
						bestAt = seg.SubmittedAt
						best = seg.UUID
					}
				}
				if best != "" {
					v = best
				}
			} else if prop == "warningReason" {
				v = ""
			} else if prop == "deArrowWarningReason" {
				v = 0
			}
		case "ignoredSegmentCount", "viewCount", "ignoredViewCount", "warnings":
			v, err = replicaValue[int64](ctx, a, infoQueries[prop], id)
		}
		if err != nil {
			status(w, 500)
			return
		}
		out[prop] = v
	}
	if len(out) == 0 {
		invalid(w, "No valid values specified")
		return
	}
	reply(w, out)
}
