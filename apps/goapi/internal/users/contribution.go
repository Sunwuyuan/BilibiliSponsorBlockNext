package users

import (
	"math"
	"sort"
	"time"
)

const rewardSQL = `CASE WHEN "endTime"<"startTime" THEN 0 WHEN "endTime"-"startTime">? THEN ? ELSE "endTime"-"startTime" END`
const eligible = `"userID"=? AND "votes">-2 AND "shadowHidden"!=?`
const recordedSkips = `"contributor_public_id"=? AND "service"='YouTube' AND "action_type"='skip' AND "stat_date">=? AND "stat_date"<=?`
const dailySums = `CAST(SUM("skip_count") AS BIGINT) AS skips, CAST(SUM("saved_ms") AS BIGINT) AS "savedMs"`

func (r reader) contributionStats(q dashboardQuery) (record, error) {
	excluded := q.excludedShadow
	dateSQL := `date("timeSubmitted"/1000,'unixepoch','+8 hours')`
	if r.postgres {
		dateSQL = `to_char(to_timestamp("timeSubmitted"/1000.0) AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD')`
	}
	start := time.Date(q.year, 1, 1, 0, 0, 0, 0, beijing)
	now := q.now.UnixMilli()
	today := day(q.now)
	calendar, err := r.rows(`SELECT `+dateSQL+` AS date,COUNT(*) AS count FROM "sponsorTimes" WHERE `+eligible+` AND "timeSubmitted">=? AND "timeSubmitted"<? GROUP BY 1 ORDER BY 1`, q.user, excluded, start.UnixMilli(), min(start.AddDate(1, 0, 0).UnixMilli(), now+1))
	if err != nil {
		return nil, err
	}
	result := record{"apiVersion": 1, "publicUserID": q.user, "year": q.year, "today": today, "submissions": calendar}
	if q.calendar {
		return result, nil
	}
	todayCount := any(int64(0))
	if q.year == q.now.Year() {
		for _, v := range calendar {
			if v["date"] == today {
				todayCount = v["count"]
				break
			}
		}
	} else {
		row, err := r.one(`SELECT COUNT(*) AS count FROM "sponsorTimes" WHERE `+eligible+` AND "timeSubmitted">=? AND "timeSubmitted"<=?`, q.user, excluded, midnight(q.now).UnixMilli(), now)
		if err != nil {
			return nil, err
		}
		todayCount = row["count"]
	}
	result["todaySubmissions"] = todayCount
	coverageDay := day(r.started)
	detailDay := day(q.now.AddDate(0, 0, -6))
	impactStart := midnight(q.now).AddDate(0, 0, -89)
	impact, err := r.rows(`SELECT CAST("stat_date" AS TEXT) AS date,`+dailySums+` FROM `+r.daily+` WHERE `+recordedSkips+` AND `+visibility(true)+` GROUP BY "stat_date"`, q.user, day(impactStart), today, q.user, q.user)
	if err != nil {
		return nil, err
	}
	byDate := make(map[string]record, len(impact))
	for _, v := range impact {
		byDate[v["date"].(string)] = v
	}
	days := make([]record, 0, 90)
	for offset := range 90 {
		date := day(impactStart.AddDate(0, 0, offset))
		v := byDate[date]
		if v == nil {
			v = record{"date": date, "skips": 0, "savedMs": 0}
		}
		switch {
		case date < coverageDay:
			v["status"] = "unavailable"
			v["skips"] = nil
			v["savedMs"] = nil
		case date == coverageDay || date == today:
			v["status"] = "partial"
		default:
			v["status"] = "complete"
		}
		days = append(days, v)
	}
	result["impact"] = days
	detailCoverage := max(detailDay, coverageDay)
	result["categories"], err = r.rows(`SELECT CAST("stat_date" AS TEXT) AS date,"category",`+dailySums+` FROM `+r.daily+` WHERE `+recordedSkips+` AND `+visibility(true)+` GROUP BY "stat_date","category" ORDER BY 1,2`, q.user, detailCoverage, today, q.user, q.user)
	if err != nil {
		return nil, err
	}
	base := `SELECT ` + segmentFields + `,t.skips,t."savedMs" FROM (SELECT "segment_uuid",` + dailySums + ` FROM ` + r.daily + ` WHERE ` + recordedSkips + ` GROUP BY "segment_uuid" HAVING SUM("skip_count")>0) t JOIN "sponsorTimes" s ON s."UUID"=t."segment_uuid" WHERE s."userID"=? AND ` + visibleSkip
	result["topSegments"], err = r.rank(base, q.user, detailCoverage, today, q.user)
	if err != nil {
		return nil, err
	}
	cap := max(0, r.reward)
	lifetime, err := r.one(`SELECT COUNT(*) AS submissions,
		COUNT(CASE WHEN "actionType"='skip' AND "shadowHidden"!=1 THEN 1 END) AS "skipSegments",
		COUNT(CASE WHEN "actionType"='skip' AND "shadowHidden"!=1 AND "views">0 THEN 1 END) AS "usedSegments",
		COALESCE(SUM(CASE WHEN "shadowHidden"!=1 THEN "views" ELSE 0 END),0) AS skips,
		CAST(COALESCE(SUM(CASE WHEN "shadowHidden"!=1 THEN "views"*(`+rewardSQL+`)*1000 ELSE 0 END),0) AS DOUBLE PRECISION) AS "savedMs",
		COUNT(CASE WHEN "votes">0 AND "hidden"=0 THEN 1 END) AS "positiveSegments"
		FROM "sponsorTimes" WHERE `+eligible, cap, cap, q.user, excluded)
	if err != nil {
		return nil, err
	}
	lifetime["savedMs"] = math.Round(number(lifetime["savedMs"]))
	result["lifetime"] = lifetime
	history := `SELECT ` + segmentFields + `,"views" AS skips,CAST("views"*(` + rewardSQL + `)*1000 AS DOUBLE PRECISION) AS "savedMs" FROM "sponsorTimes" s WHERE ` + visibleSkip + ` AND "userID"=? AND "views">0 AND "timeSubmitted"<=?`
	result["historicalTopSegments"], err = r.rank(history, cap, cap, q.user, now)
	if err != nil {
		return nil, err
	}
	recent, err := r.rows(`SELECT `+segmentFields+`,`+videoFields+`,s."actionType",s."timeSubmitted",
		CASE WHEN s."actionType"!='skip' THEN NULL WHEN s."shadowHidden"=1 OR s."views"<0 THEN 0 ELSE s."views" END AS skips,
		CASE WHEN s."hidden"!=0 OR s."votes"<=-2 THEN 'hidden' ELSE 'visible' END AS status,
		CASE WHEN s."votes">0 THEN 1 ELSE 0 END AS positive
		FROM "sponsorTimes" s `+withVideo+` WHERE s."userID"=? AND s."service"='YouTube' AND s."timeSubmitted"<=?
		ORDER BY s."timeSubmitted" DESC,s."UUID" LIMIT 10`, q.user, now)
	if err != nil {
		return nil, err
	}
	for _, v := range recent {
		v["positive"] = v["positive"] == int64(1)
	}
	result["recentSubmissions"] = recent
	names, err := r.rows(`SELECT "userName" FROM "userNames" WHERE "userID"=? LIMIT 1`, q.user)
	if err != nil {
		return nil, err
	}
	result["userName"] = q.user
	if len(names) > 0 {
		if name, _ := names[0]["userName"].(string); name != "" {
			result["userName"] = name
		}
	}
	full := midnight(r.started)
	if !r.started.Equal(full) {
		full = full.AddDate(0, 0, 1)
	}
	result["fullCollectionStart"] = day(full)
	result["detailStart"] = detailDay
	result["generatedAt"] = generated(q.now)
	result["timezone"] = "Asia/Shanghai"
	result["collectionStartedAt"] = r.coverage
	result["submissionBasis"] = "existing_segments"
	return result, nil
}

func number(v any) float64 {
	switch n := v.(type) {
	case int64:
		return float64(n)
	case float64:
		return n
	default:
		return 0
	}
}

// Select the union of the two top tens before fetching metadata. A popular short
// segment and a long segment with fewer skips can lead different rankings.
func (r reader) rank(base string, args ...any) (record, error) {
	rows, err := r.rows(`WITH base AS (`+base+`), ranked AS (
		SELECT *, ROW_NUMBER() OVER(ORDER BY skips DESC,"savedMs" DESC,uuid) AS sr,
		ROW_NUMBER() OVER(ORDER BY "savedMs" DESC,skips DESC,uuid) AS tr FROM base
	) SELECT s.uuid,s."videoID",s.cid,s."startTime",s."endTime",s.category,s.skips,s."savedMs",`+videoFields+`
		FROM ranked s `+withVideo+` WHERE sr<=10 OR tr<=10`, args...)
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		row["savedMs"] = math.Round(number(row["savedMs"]))
	}
	top := func(first, second string) []record {
		list := append([]record{}, rows...)
		sort.Slice(list, func(i, j int) bool {
			a, b := list[i], list[j]
			for _, metric := range []string{first, second} {
				av, bv := number(a[metric]), number(b[metric])
				if av != bv {
					return av > bv
				}
			}
			return a["uuid"].(string) < b["uuid"].(string)
		})
		return list[:min(10, len(list))]
	}
	return record{"bySkips": top("skips", "savedMs"), "bySavedMs": top("savedMs", "skips")}, nil
}
