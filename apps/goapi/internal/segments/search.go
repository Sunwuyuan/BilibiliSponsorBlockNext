package segments

import (
	"encoding/json"
	"fmt"
	"math"
	"mime"
	"net/http"
	"net/url"
	"slices"
	"sort"
	"strconv"
	"strings"

	"bsb/goapi/internal/federation"
)

func searchList(q url.Values, single, plural string, fallback []string) ([]string, bool) {
	values := fallback
	if len(q[plural]) != 0 {
		var arr []any
		if json.Unmarshal([]byte(q.Get(plural)), &arr) != nil || arr == nil {
			return nil, false
		}
		values = nil
		for _, v := range arr {
			if s, ok := v.(string); ok && token.MatchString(s) {
				values = append(values, s)
			}
		}
	} else if len(q[single]) != 0 {
		values = nil
		for _, s := range q[single] {
			if token.MatchString(s) {
				values = append(values, s)
			}
		}
	}
	return values, true
}

func numeric(q url.Values, key string, fallback float64) float64 {
	if !q.Has(key) {
		return fallback
	}
	s := strings.TrimSpace(q.Get(key))
	if s == "" {
		return 0
	}
	n, err := strconv.ParseFloat(s, 64)
	if err != nil {
		return math.NaN()
	}
	return n
}
func number(v any) float64 { n, _ := strconv.ParseFloat(fmt.Sprint(v), 64); return n }

func (a api) search(w http.ResponseWriter, r *http.Request) {
	q := listQuery(r.URL)
	const allowed = "videoID category categories actionType actionTypes service page limit sortBy sortDir minVotes maxVotes minViews maxViews locked hidden ignored"
	if !known(q, allowed) {
		fail(w, 400, "Unknown parameter provided.")
		return
	}
	mediaType, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	var body map[string]any
	if r.Body != nil && r.ContentLength != 0 && mediaType == "application/json" {
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			fail(w, 400, "Invalid JSON")
			return
		}
		for key := range body {
			if !slices.Contains(strings.Fields(allowed), key) {
				fail(w, 400, "Unknown parameter provided.")
				return
			}
		}
	}
	for _, key := range strings.Fields("page limit sortDir minVotes maxVotes minViews maxViews locked hidden ignored") {
		v := body[key]
		if q.Has(key) || v == nil {
			continue
		}
		if _, ok := v.(bool); ok && (key == "locked" || key == "hidden" || key == "ignored") {
			continue
		}
		q.Set(key, fmt.Sprint(v))
	}
	if (q.Has("category") && q.Has("categories")) || (q.Has("actionType") && q.Has("actionTypes")) {
		fail(w, 400, "Conflicting parameters provided.")
		return
	}
	video := q.Get("videoID")
	if video == "" {
		fail(w, 400, "videoID not specified")
		return
	}
	cats, ok := searchList(q, "category", "categories", nil)
	if !ok {
		fail(w, 400, "Categories parameter does not match format requirements.")
		return
	}
	for _, s := range cats {
		if !a.cats[s].Enabled {
			fail(w, 400, "Unknown category provided.")
			return
		}
	}
	actions, ok := searchList(q, "actionType", "actionTypes", []string{"skip"})
	if !ok {
		fail(w, 400, "actionTypes parameter does not match format requirements.")
		return
	}
	for _, s := range actions {
		if !slices.Contains([]string{"skip", "mute", "full", "poi"}, s) {
			fail(w, 400, "Unknown actionType provided.")
			return
		}
	}
	page := numeric(q, "page", 0)
	if page < 0 || page != math.Trunc(page) || math.IsInf(page, 0) {
		page = 0
	}
	limit := numeric(q, "limit", 10)
	if limit < 1 || limit > 100 || limit != math.Trunc(limit) {
		limit = 10
	}
	minVotes, maxVotes := numeric(q, "minVotes", -3), numeric(q, "maxVotes", math.Inf(1))
	minViews, maxViews := numeric(q, "minViews", -1), numeric(q, "maxViews", math.Inf(1))
	rows, err := a.db.QueryContext(r.Context(), `SELECT cid,"UUID","timeSubmitted","startTime","endTime",category,"actionType",votes,views,locked,hidden,"shadowHidden","userID",description FROM "sponsorTimes" WHERE "videoID"=$1 AND service='YouTube' ORDER BY "timeSubmitted"`, video)
	if err != nil {
		fail(w, 500, "Internal Server Error")
		return
	}
	defer rows.Close()
	found := false
	seenUUIDs := map[string]bool{}
	items := []map[string]any{}
	for rows.Next() {
		found = true
		row, err := scanMap(rows)
		if err != nil {
			fail(w, 500, "Internal Server Error")
			return
		}
		seenUUIDs[fmt.Sprint(row["UUID"])] = true
		votes, views := number(row["votes"]), number(row["views"])
		hidden := number(row["hidden"]) != 0
		if votes < minVotes || votes > maxVotes || views < minViews || views > maxViews || (q.Get("locked") == "false" && number(row["locked"]) != 0) || (q.Get("hidden") == "false" && hidden) || (q.Get("ignored") == "false" && (votes <= -2 || hidden || number(row["shadowHidden"]) != 0)) {
			continue
		}
		if len(cats) > 0 && !slices.Contains(cats, fmt.Sprint(row["category"])) {
			continue
		}
		if slices.Contains(actions, fmt.Sprint(row["actionType"])) {
			items = append(items, row)
		}
	}
	if rows.Err() != nil {
		fail(w, 500, "Internal Server Error")
		return
	}
	fedAdded := false
	if remote, err := federation.SegmentsByVideo(r.Context(), a.mux, video); err == nil {
		for _, seg := range remote {
			if seenUUIDs[seg.UUID] {
				continue
			}
			found = true
			seenUUIDs[seg.UUID] = true
			votes := float64(seg.Votes)
			var views int64
			if seg.Views != nil {
				views = *seg.Views
			}
			if votes < minVotes || votes > maxVotes || float64(views) < minViews || float64(views) > maxViews || (q.Get("ignored") == "false" && votes <= -2) {
				continue
			}
			if !a.cats[seg.Category].Enabled || (len(cats) > 0 && !slices.Contains(cats, seg.Category)) {
				continue
			}
			if slices.Contains(actions, seg.Action) {
				items = append(items, map[string]any{
					"cid":           seg.CID,
					"UUID":          seg.UUID,
					"timeSubmitted": seg.SubmittedAt,
					"startTime":     seg.Start,
					"endTime":       seg.End,
					"category":      seg.Category,
					"actionType":    seg.Action,
					"votes":         seg.Votes,
					"views":         views,
					"locked":        0,
					"hidden":        0,
					"shadowHidden":  0,
					"userID":        seg.User,
					"description":   "",
				})
				fedAdded = true
			}
		}
	}
	if !found {
		fail(w, 404, "Not Found")
		return
	}
	if fedAdded {
		sort.SliceStable(items, func(i, j int) bool {
			return number(items[i]["timeSubmitted"]) < number(items[j]["timeSubmitted"])
		})
	}
	sortBy := q.Get("sortBy")
	fields := []string{"timeSubmitted", "startTime", "endTime", "votes", "views"}
	if !slices.ContainsFunc(fields, func(f string) bool { return strings.EqualFold(strings.TrimSpace(sortBy), f) }) {
		sortBy, _ = body["sortBy"].(string)
	}
	for _, field := range fields[1:] {
		if strings.EqualFold(strings.TrimSpace(sortBy), field) {
			sort.SliceStable(items, func(i, j int) bool {
				l, r := number(items[i][field]), number(items[j][field])
				if q.Get("sortDir") == "desc" {
					return l > r
				}
				return l < r
			})
			break
		}
	}
	start := int(math.Min(float64(len(items)), page*limit))
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	json.NewEncoder(w).Encode(map[string]any{"segmentCount": len(items), "page": page, "segments": items[start:min(len(items), start+int(limit))]})
}
