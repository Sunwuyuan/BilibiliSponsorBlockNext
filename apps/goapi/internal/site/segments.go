package site

import (
	"context"
	"database/sql"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
)

var allColumns = strings.Fields("timesubmitted videoid starttime endtime length votes views category actiontype hidden shadowhidden uuid username userid")
var videoColumns = strings.Fields("timesubmitted starttime endtime length votes views category shadowhidden uuid username actiontype hidden userid")
var userColumns = strings.Fields("timesubmitted videoid starttime endtime length votes views category shadowhidden uuid actiontype hidden")
var fields = map[string]string{"timesubmitted": `s."timeSubmitted"`, "videoid": `s."videoID"`, "starttime": `s."startTime"`, "endtime": `s."endTime"`, "length": `(s."endTime"-s."startTime")`, "votes": "s.votes", "views": "s.views", "category": "s.category", "actiontype": `s."actionType"`, "hidden": "s.hidden", "shadowhidden": `s."shadowHidden"`, "uuid": `s."UUID"`, "username": `u."userName"`, "userid": `s."userID"`}

const segmentFrom = ` FROM "sponsorTimes" s LEFT JOIN "userNames" u USING ("userID") `

var segmentSelect = func() string {
	cols := []string{}
	for _, key := range allColumns {
		cols = append(cols, fields[key]+" AS "+key)
	}
	return "SELECT " + strings.Join(cols, ", ") + `,s.locked,s.description,s."userAgent" AS useragent,s."videoDuration" AS duration,EXISTS(SELECT 1 FROM "vipUsers" v WHERE v."userID"=s."userID") AS vip` + segmentFrom
}()

func formatRecord(row object) object {
	for _, k := range []string{"votes", "views", "hidden", "shadowhidden", "locked"} {
		row[k] = fmt.Sprint(row[k])
	}
	for _, k := range []string{"duration", "starttime", "endtime", "length"} {
		row[k] = clock(row[k])
	}
	row["category"] = label(row["category"])
	row["timesubmitted"] = timestamp(time.UnixMilli(int64(numeric(row["timesubmitted"]))))
	if _, ok := row["vip"].(bool); !ok {
		row["vip"] = numeric(row["vip"]) != 0
	}
	return row
}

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
				n, err := strconv.ParseFloat(strings.TrimSpace(raw), 64)
				if err == nil && !math.IsNaN(n) && !math.IsInf(n, 0) {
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
	video, user := "", ""
	var target object
	data := object{"locks": []any{}, "warnings": []any{}, "target": nil}
	columns := allColumns
	filters := []string{}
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
			if err := s.accountSearch(ctx, data, name, q.Get("matches")); err != nil {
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
		if len(rows) == 0 {
			return missing(w)
		}
		target = rows[0]
		video = fmt.Sprint(target["videoid"])
		user = fmt.Sprint(target["userid"])
		data["start"] = math.Max(0, math.Floor(numeric(target["starttime"]))-2)
		data["target"] = formatRecord(target)
	}
	var p predicates
	if kind != "index" {
		filters = strings.Fields("votes views category shadowhidden uuid")
		if video == "" {
			columns = userColumns
			filters = append([]string{"videoid"}, filters...)
		} else {
			columns = videoColumns
			filters = append(filters, "username", "user")
		}
		filters = append(filters, "actiontype")
	}
	if video != "" {
		data["videoid"] = video
		p.add(fields["videoid"] + "=" + p.bind(video))
		if err := s.videoInfo(ctx, data, video, target == nil, q.Get("bindings")); err != nil {
			return err
		}
	}
	if user != "" {
		if target == nil {
			data["userid"] = user
			p.add(fields["userid"] + "=" + p.bind(user))
		}
		ok, err := s.userInfo(ctx, data, user, target == nil)
		if err != nil {
			return err
		}
		if !ok {
			return missing(w)
		}
	}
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
	var err error
	if kind == "index" {
		count, err = cached(s, "index-count", 30*time.Second, countRows)
	} else {
		count, err = countRows()
	}
	if err != nil {
		return err
	}
	number, pages, offset := bounds(q.Get("page"), count, 25)
	sort := q.Get("sort")
	if sort == "" {
		sort = "-timesubmitted"
	}
	key := strings.TrimPrefix(sort, "-")
	order := fields["timesubmitted"] + " DESC"
	if slices.Contains(columns, key) {
		direction := " ASC"
		if strings.HasPrefix(sort, "-") {
			direction = " DESC"
		}
		order = fields[key] + direction + " NULLS LAST"
	}
	query := segmentSelect + clause + " ORDER BY " + order + `,s."UUID" LIMIT 25 OFFSET ` + p.bind(offset)
	rows, err := s.rows(ctx, query, p.args...)
	if err != nil {
		return err
	}
	for _, row := range rows {
		formatRecord(row)
	}
	data["updated"], err = cached(s, "updated", 30*time.Second, func() (string, error) {
		var updated sql.NullString
		err := s.db.QueryRowContext(ctx, `SELECT value FROM config WHERE key='updated'`).Scan(&updated)
		if err != nil && err != sql.ErrNoRows {
			return "", err
		}
		for _, layout := range []string{time.RFC3339Nano, "2006-01-02 15:04:05-07", "2006-01-02 15:04:05", "2006-01-02"} {
			if t, err := time.Parse(layout, updated.String); err == nil {
				return timestamp(t), nil
			}
		}
		return "更新时间未知", nil
	})
	if err != nil {
		return err
	}
	data["records"], data["columns"], data["filters"], data["kind"], data["categories"], data["number"], data["pages"] = rows, columns, filters, kind, labels, number, pages
	return send(w, 200, data)
}

func (s server) accountSearch(ctx context.Context, data object, name, page string) error {
	var count int
	const from = ` FROM "userNames" WHERE "userName"=$1`
	if err := s.db.QueryRowContext(ctx, "SELECT count(*)"+from, name).Scan(&count); err != nil {
		return err
	}
	number, pages, offset := bounds(page, count, 50)
	rows, err := s.rows(ctx, `SELECT "userID"`+from+` ORDER BY "userID" LIMIT 50 OFFSET $2`, name, offset)
	if err != nil {
		return err
	}
	ids := []any{}
	for _, row := range rows {
		ids = append(ids, row["userID"])
	}
	data["account_search"] = object{"name": name, "number": number, "pages": pages, "ids": ids}
	return nil
}

const counts = `count(*),count(*) FILTER(WHERE votes<=-2),count(*) FILTER(WHERE votes>=-1 AND (hidden=1 OR "shadowHidden">=1))`

func (s server) videoInfo(ctx context.Context, data object, id string, bindings bool, page string) error {
	var submissions, ignored, hidden int
	err := s.db.QueryRowContext(ctx, `SELECT `+counts+` FROM "sponsorTimes" WHERE "videoID"=$1`, id).Scan(&submissions, &ignored, &hidden)
	if err != nil {
		return err
	}
	data["submissions"], data["ignored"], data["hidden"] = submissions, ignored, hidden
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
	number, pages, offset := bounds(page, n, 25)
	rows, err = s.rows(ctx, `SELECT "UUID" AS uuid,"ytbID" AS youtube,cid,cast(votes AS text) AS votes`+from+` ORDER BY cid,"UUID" LIMIT 25 OFFSET $2`, id, offset)
	data["binding_page"], data["binding_pages"], data["youtube_bindings"] = number, pages, rows
	return err
}

func (s server) userInfo(ctx context.Context, data object, id string, warnings bool) (bool, error) {
	var submissions, ignored, hidden int
	var views sql.NullFloat64
	var ignoredViews float64
	err := s.db.QueryRowContext(ctx, `SELECT `+counts+`,sum(views),coalesce(sum(views) FILTER(WHERE votes<=-2),0) FROM "sponsorTimes" WHERE "userID"=$1`, id).Scan(&submissions, &ignored, &hidden, &views, &ignoredViews)
	if err != nil {
		return false, err
	}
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
