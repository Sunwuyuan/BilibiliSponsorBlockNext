package site

import (
	"context"
	"database/sql"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"bsb/goapi/internal/browser"
	"bsb/goapi/internal/federation"
	"github.com/lib/pq"
)

var fields = map[string]string{"timesubmitted": `s."timeSubmitted"`, "videoid": `s."videoID"`, "starttime": `s."startTime"`, "endtime": `s."endTime"`, "length": `(s."endTime"-s."startTime")`, "votes": "s.votes", "views": "s.views", "category": "s.category", "actiontype": `s."actionType"`, "hidden": "s.hidden", "shadowhidden": `s."shadowHidden"`, "uuid": `s."UUID"`, "username": `u."userName"`, "userid": `s."userID"`}

const segmentFrom = ` FROM "sponsorTimes" s LEFT JOIN "userNames" u USING ("userID") `

var segmentSelect = func() string {
	cols := []string{}
	allColumns, _ := browser.Columns("index")
	for _, key := range allColumns {
		cols = append(cols, fields[key]+" AS "+key)
	}
	return "SELECT " + strings.Join(cols, ", ") + `,s.locked,s.description,s."userAgent" AS useragent,s."videoDuration" AS duration,EXISTS(SELECT 1 FROM "vipUsers" v WHERE v."userID"=s."userID") AS vip` + segmentFrom
}()

type predicates struct {
	clauses []string
	args    []any
}

func (p *predicates) bind(v any) string {
	p.args = append(p.args, v)
	return fmt.Sprintf("$%d", len(p.args))
}
func (p *predicates) add(expr string) { p.clauses = append(p.clauses, expr) }
func (p *predicates) filters(q url.Values, keys []string) {
	for _, k := range keys {
		field := fields[k]
		v := q.Get(k)
		switch k {
		case "votes", "views":
			for _, limit := range []struct{ suffix, op string }{{"_min", ">="}, {"_max", "<="}} {
				raw := q.Get(k + limit.suffix)
				if n, ok := browser.Limit(raw); ok {
					p.add("CAST(" + field + " AS DOUBLE PRECISION)" + limit.op + p.bind(n))
				}
			}
		default:
			if v == "" {
				continue
			}
			switch k {
			case "category", "actiontype":
				params := []string{}
				for _, val := range q[k] {
					params = append(params, p.bind(val))
				}
				p.add(field + " IN (" + strings.Join(params, ",") + ")")
			case "shadowhidden":
				if v == "1" {
					p.add(field + ">=1")
				} else {
					p.add(field + "=0")
				}
			case "username":
				escaped := strings.NewReplacer("!", "!!", "%", "!%", "_", "!_").Replace(v)
				p.add("lower(" + field + ") LIKE lower(" + p.bind("%"+escaped+"%") + ") ESCAPE '!'")
			case "user":
				p.add(fields["userid"] + "=" + p.bind(v))
			default:
				p.add(field + "=" + p.bind(v))
			}
		}
	}
}

func (s server) segments(w http.ResponseWriter, r *http.Request, kind string) error {
	ctx := r.Context()
	q := r.URL.Query()
	id := r.PathValue("id")
	mux := s.mux
	if q.Get("local") == "1" {
		mux = nil
	}
	origin := federation.LocalOrigin(mux)
	video, user := "", ""
	var target object
	data := object{"locks": []any{}, "warnings": []any{}, "target": nil, "origin": origin}
	switch kind {
	case "browser":
		kind = "index"
		if v := q.Get("videoid"); v != "" {
			match := videoID.FindStringSubmatch(strings.TrimSpace(v))
			if match == nil {
				return missing(w)
			}
			http.Redirect(w, r, "/api/site/video/"+match[1]+"/", 302)
			return nil
		}
		for _, key := range []string{"userid", "uuid"} {
			if v := q.Get(key); v != "" {
				http.Redirect(w, r, "/api/site/"+key+"/"+url.PathEscape(v)+"/", 302)
				return nil
			}
		}
		if name := q.Get("username"); name != "" {
			if err := s.accountSearch(ctx, mux, data, name, q.Get("matches")); err != nil {
				return err
			}
		}
	case "video":
		video = id
	case "userid":
		user = id
	case "uuid":
		rows, err := s.rows(ctx, segmentSelect+` WHERE s."UUID"=$1`, id)
		if err != nil {
			return err
		}
		origins, err := federation.BrowserOrigins(ctx, mux, id)
		if err != nil {
			return err
		}
		if len(rows) > 0 {
			target = rows[0]
			video = fmt.Sprint(target["videoid"])
			data["target_origin"] = origin
			if origin != "" {
				origins = append([]string{origin}, origins...)
			}
		} else {
			seg, err := federation.SegmentByUUID(ctx, mux, id)
			if err != nil {
				return err
			}
			if seg == nil {
				return missing(w)
			}
			video = seg.Video
			data["target_origin"] = seg.Origin
		}
		data["target_origins"] = origins
	}
	columns, filters := browser.Columns(kind)
	order := browser.Sort(q.Get("sort"), columns)
	var shared []object
	var err error
	if kind == "index" && origin != "" {
		// Keep the common recent-first view sorted once. Only the first offset+size
		// journal rows can possibly be on this page. Never mutate cached rows.
		recent := browser.Order{Key: "timesubmitted", Desc: true}
		shared, err = cached(s, "browser-remote", 10*time.Second, func() ([]object, error) {
			records, err := federation.BrowserRecords(ctx, mux, "", "")
			slices.SortFunc(records, recent.Compare)
			return records, err
		})
		if order != recent || len(q) > 0 {
			shared = slices.Clone(shared)
		}
		if order != recent {
			slices.SortFunc(shared, order.Compare)
		}
	} else {
		shared, err = federation.BrowserRecords(ctx, mux, video, user)
	}
	if err != nil {
		return err
	}
	if kind == "uuid" {
		if target == nil {
			for _, row := range shared {
				if row["uuid"] == id {
					target = row
					break
				}
			}
			if target == nil {
				return missing(w)
			}
		}
		user = fmt.Sprint(target["userid"])
		if target["duration"] == nil && target["cid"] != nil && target["cid"] != "" {
			// A BV can have several parts. Only use an unambiguous duration from
			// visible submissions for this exact CID, and mark its provenance.
			var duration sql.NullFloat64
			err := s.db.QueryRowContext(ctx, `SELECT CASE WHEN min("videoDuration")=max("videoDuration") THEN min("videoDuration") END
				FROM "sponsorTimes" WHERE "videoID"=$1 AND cid=$2 AND "videoDuration">0 AND hidden=0 AND "shadowHidden"=0 AND votes>-2`, video, target["cid"]).Scan(&duration)
			if err != nil {
				return err
			}
			if duration.Valid && duration.Float64 >= numeric(target["endtime"]) {
				target["duration"], target["duration_local"] = duration.Float64, true
			}
		}
		data["start"] = math.Max(0, math.Floor(numeric(target["starttime"]))-2)
		data["target"] = browser.Format(target)
	}
	var p predicates
	if video != "" {
		data["videoid"] = video
		p.add(fields["videoid"] + "=" + p.bind(video))
		if err := s.videoInfo(ctx, mux, data, video, len(shared), target == nil, q.Get("bindings")); err != nil {
			return err
		}
	}
	if user != "" {
		if target == nil {
			data["userid"] = user
			p.add(fields["userid"] + "=" + p.bind(user))
		}
		userRows := shared
		if target != nil {
			userRows, err = federation.BrowserRecords(ctx, mux, "", user)
			if err != nil {
				return err
			}
		}
		ok, err := s.userInfo(ctx, data, user, target == nil, userRows)
		if err != nil {
			return err
		}
		if !ok {
			return missing(w)
		}
	}
	shared = browser.Filter(shared, q, filters)
	p.filters(q, filters)
	clause := ""
	if len(p.clauses) > 0 {
		clause = " WHERE " + strings.Join(p.clauses, " AND ")
	}
	countRows := func() (int, error) {
		var count int
		err := s.db.QueryRowContext(ctx, "SELECT count(*)"+segmentFrom+clause, p.args...).Scan(&count)
		return count, err
	}
	var count int
	if kind == "index" && clause == "" {
		count, err = cached(s, "index-count", 30*time.Second, countRows)
	} else {
		count, err = countRows()
	}
	if err != nil {
		return err
	}
	number, pages, offset := bounds(q.Get("page"), count+len(shared), browser.Size)
	if kind == "index" {
		shared = shared[:min(len(shared), offset+browser.Size)]
	}
	rows, err := s.mergedPage(ctx, segmentSelect+clause, &p, fields[order.Key], order, shared, offset)
	if err != nil {
		return err
	}
	for i, row := range rows {
		rows[i] = browser.Format(row)
	}
	data["updated"] = timestamp(time.Now())
	data["records"], data["columns"], data["filters"], data["kind"], data["categories"], data["number"], data["pages"] = rows, columns, filters, kind, labels, number, pages
	return send(w, 200, data)
}

// Only len(shared) local rows can move past the requested page. Skip the
// guaranteed prefix in SQL, then compare the remaining raw values before slicing.
func (s server) mergedPage(ctx context.Context, query string, p *predicates, field string, order browser.Order, shared []object, offset int) ([]object, error) {
	shift := min(offset, len(shared))
	limit := shift + browser.Size
	uuid := `"UUID"`
	if _, pg := s.db.Driver().(*pq.Driver); pg && len(shared) > 0 {
		if order.Text() {
			field += ` COLLATE "C"`
		}
		uuid += ` COLLATE "C"`
	}
	if order.Desc {
		field += " DESC"
	}
	query += " ORDER BY " + field + " NULLS LAST," + uuid + " LIMIT " + p.bind(limit) + " OFFSET " + p.bind(offset-shift)
	rows, err := s.rows(ctx, query, p.args...)
	if err != nil || len(shared) == 0 {
		return rows, err
	}
	rows = append(rows, shared...)
	slices.SortFunc(rows, order.Compare)
	return rows[shift:min(limit, len(rows))], nil
}

func (s server) accountSearch(ctx context.Context, mux *http.ServeMux, data object, name, page string) error {
	rows, err := s.rows(ctx, `SELECT "userID" FROM "userNames" WHERE "userName"=$1`, name)
	if err != nil {
		return err
	}
	ids := []string{}
	for _, row := range rows {
		ids = append(ids, row["userID"].(string))
	}
	matches, err := federation.BrowserAccounts(ctx, mux, name)
	if err != nil {
		return err
	}
	for _, match := range matches {
		ids = append(ids, match.UserID)
	}
	slices.Sort(ids)
	ids = slices.Compact(ids)
	number, pages, offset := bounds(page, len(ids), 50)
	data["account_search"] = object{"name": name, "number": number, "pages": pages, "ids": ids[offset:min(len(ids), offset+50)]}
	return nil
}

const counts = `count(*),count(*) FILTER(WHERE votes<=-2),count(*) FILTER(WHERE votes>=-1 AND (hidden=1 OR "shadowHidden">=1))`

func (s server) videoInfo(ctx context.Context, mux *http.ServeMux, data object, id string, remoteCount int, bindings bool, page string) error {
	var submissions, ignored, hidden int
	err := s.db.QueryRowContext(ctx, `SELECT `+counts+` FROM "sponsorTimes" WHERE "videoID"=$1`, id).Scan(&submissions, &ignored, &hidden)
	if err != nil {
		return err
	}
	data["submissions"], data["ignored"], data["hidden"] = submissions-ignored-hidden+remoteCount, ignored, hidden
	rows, err := s.rows(ctx, `SELECT "actionType",category,reason FROM "lockCategories" WHERE "videoID"=$1`, id)
	if err != nil {
		return err
	}
	locks := [][]any{}
	for _, action := range []string{"skip", "full", "mute"} {
		for _, row := range rows {
			if row["actionType"] == action {
				locks = append(locks, []any{action, label(row["category"]), row["reason"]})
			}
		}
	}
	data["locks"] = locks
	if !bindings {
		return nil
	}
	const from = ` FROM "portVideo" WHERE "bvID"=$1 AND hidden=0 AND votes>-2`
	var n int
	if err := s.db.QueryRowContext(ctx, "SELECT count(*)"+from, id).Scan(&n); err != nil {
		return err
	}
	shared, err := federation.BrowserPorts(ctx, mux, id)
	if err != nil {
		return err
	}
	number, pages, offset := bounds(page, n+len(shared), browser.Size)
	rows, err = s.mergedPage(ctx, `SELECT "UUID" AS uuid,"ytbID" AS youtube,cid,cast(votes AS text) AS votes`+from, &predicates{args: []any{id}}, "cid", browser.Order{Key: "cid"}, shared, offset)
	data["binding_page"], data["binding_pages"], data["youtube_bindings"] = number, pages, rows
	return err
}

func (s server) userInfo(ctx context.Context, data object, id string, warnings bool, shared []object) (bool, error) {
	var submissions, ignored, hidden int
	var views sql.NullFloat64
	var ignoredViews float64
	err := s.db.QueryRowContext(ctx, `SELECT `+counts+`,sum(views),coalesce(sum(views) FILTER(WHERE votes<=-2),0) FROM "sponsorTimes" WHERE "userID"=$1`, id).Scan(&submissions, &ignored, &hidden, &views, &ignoredViews)
	if err != nil {
		return false, err
	}
	origins := []string{}
	if submissions > 0 && data["origin"] != "" {
		origins = append(origins, data["origin"].(string))
	}
	for _, row := range shared {
		origin := row["origin"].(string)
		if !slices.Contains(origins, origin) {
			origins = append(origins, origin)
		}
	}
	data["user_origins"] = origins
	remoteViews, complete := browser.CompleteViews(shared)
	data["views_partial"] = !complete
	if complete && len(shared) > 0 {
		views.Float64 += remoteViews
		views.Valid = true
	}
	submissions += len(shared)
	if submissions == 0 && id != "PORT" && !publicID.MatchString(id) {
		return false, nil
	}
	data["user_submissions"], data["user_ignored"], data["user_hidden"], data["ignored_views"] = submissions, ignored, hidden, ignoredViews
	data["views"] = nil
	if views.Valid {
		data["views"] = views.Float64
	}
	percent := func(n, total float64) float64 {
		if total == 0 {
			return 0
		}
		return math.Round(n*1000/total) / 10
	}
	data["percent_ignored"], data["percent_ignored_views"] = percent(float64(ignored), float64(submissions)), percent(ignoredViews, views.Float64)
	var name sql.NullString
	err = s.db.QueryRowContext(ctx, `SELECT "userName" FROM "userNames" WHERE "userID"=$1`, id).Scan(&name)
	if err != nil && err != sql.ErrNoRows {
		return false, err
	}
	data["username"] = nil
	if name.String != "" {
		data["username"] = name.String
	} else if len(shared) > 0 {
		data["username"] = shared[0]["username"]
	}
	var vip bool
	if err := s.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM "vipUsers" WHERE "userID"=$1)`, id).Scan(&vip); err != nil {
		return false, err
	}
	data["vip"] = vip
	if warnings {
		rows, err := s.rows(ctx, `SELECT reason FROM warnings WHERE "userID"=$1 AND enabled=1`, id)
		if err != nil {
			return false, err
		}
		reasons := []any{}
		for _, r := range rows {
			reasons = append(reasons, r["reason"])
		}
		data["warnings"] = reasons
	}
	return true, nil
}
