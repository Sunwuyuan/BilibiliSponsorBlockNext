package users

import "strings"

const visibleSkip = `s."service"='YouTube' AND s."actionType"='skip' AND s."hidden"=0 AND s."shadowHidden"=0 AND s."votes">-2`
const segmentFields = `s."UUID" AS "uuid",s."videoID",s."cid",s."startTime",s."endTime",s."category"`
const withVideo = ` LEFT JOIN "videoInfo" v ON v."videoID"=s."videoID" AND v."cid"=s."cid" `
const videoFields = `substr(v."title",1,300) AS "title",CASE WHEN v."part">0 THEN v."part" END AS "part"`

func visibility(user bool) string {
	filter := ` WHERE "shadowHidden"=1`
	if user {
		filter += ` AND "userID"=?`
	}
	return `"segment_uuid" NOT IN (SELECT "UUID" FROM "sponsorTimes"` + filter + ` UNION ALL SELECT "UUID" FROM "archivedSponsorTimes"` + filter + `)`
}
func (r reader) validContributor(col string) string {
	if r.postgres {
		return col + ` ~ '^[a-f0-9]{64}$'`
	}
	return `(length(` + col + `)=64 AND ` + col + ` NOT GLOB '*[^a-f0-9]*')`
}
func (r reader) communityStats(q dashboardQuery) (record, error) {
	today := day(q.now)
	dailyFilter := `"stat_date"=? AND "service"='YouTube' AND "action_type"='skip'`
	totals, err := r.one(`SELECT CAST(COALESCE(SUM("skip_count"),0) AS BIGINT) AS skips,
		CAST(COALESCE(SUM("saved_ms"),0) AS BIGINT) AS "savedMs",
		COUNT(DISTINCT CASE WHEN `+r.validContributor(`"contributor_public_id"`)+` THEN "contributor_public_id" END) AS contributors
		FROM `+r.daily+` WHERE `+dailyFilter+` AND "skip_count">0 AND `+visibility(false), today)
	if err != nil {
		return nil, err
	}
	segments, err := r.rows(`WITH totals AS (
		SELECT "segment_uuid","contributor_public_id",`+dailySums+`
		FROM `+r.daily+` WHERE `+dailyFilter+` GROUP BY 1,2 HAVING SUM("skip_count")>0
	), ranked AS (
		SELECT `+segmentFields+`,t.skips,t."savedMs" FROM totals t
		JOIN "sponsorTimes" s ON s."UUID"=t."segment_uuid" AND s."userID"=t."contributor_public_id"
		WHERE `+visibleSkip+` ORDER BY t.skips DESC,t."savedMs" DESC,s."UUID" LIMIT 10
	) SELECT s.*,`+videoFields+` FROM ranked s `+withVideo+` ORDER BY s.skips DESC,s."savedMs" DESC,s.uuid`, today)
	if err != nil {
		return nil, err
	}
	const addUsername = ` SELECT s.*,(SELECT "userName" FROM "userNames" WHERE "userID"=s."publicUserID" LIMIT 1) AS "userName" FROM ranked s `
	saved, err := r.rows(`WITH ranked AS (
		SELECT d."contributor_public_id" AS "publicUserID",`+dailySums+`
		FROM `+r.daily+` d JOIN "sponsorTimes" s ON s."UUID"=d."segment_uuid" AND s."userID"=d."contributor_public_id" AND s."service"=d."service"
		WHERE d."stat_date"=? AND d."action_type"='skip' AND d."skip_count">0 AND `+visibleSkip+` AND `+r.validContributor(`d."contributor_public_id"`)+`
		GROUP BY 1 ORDER BY "savedMs" DESC,skips DESC,"publicUserID" LIMIT 5
	)`+addUsername+`ORDER BY "savedMs" DESC,skips DESC,"publicUserID"`, today)
	if err != nil {
		return nil, err
	}
	submitted, err := r.rows(`WITH ranked AS (
		SELECT "userID" AS "publicUserID",COUNT(*) AS submissions,COUNT(DISTINCT "videoID") AS videos
		FROM "sponsorTimes" WHERE "service"='YouTube' AND "timeSubmitted">=? AND "timeSubmitted"<=?
		AND "hidden"=0 AND "shadowHidden"=0 AND "votes">-2 AND `+r.validContributor(`"userID"`)+`
		GROUP BY 1 ORDER BY submissions DESC,videos DESC,"publicUserID" LIMIT 5
	)`+addUsername+`ORDER BY submissions DESC,videos DESC,"publicUserID"`, midnight(q.now).UnixMilli(), q.now.UnixMilli())
	if err != nil {
		return nil, err
	}
	for _, list := range [][]record{saved, submitted} {
		for _, row := range list {
			name, _ := row["userName"].(string)
			chars := []rune(strings.TrimSpace(name))
			if len(chars) == 0 {
				row["userName"] = row["publicUserID"]
			} else {
				row["userName"] = string(chars[:min(512, len(chars))])
			}
		}
	}
	return record{"apiVersion": 1, "today": today, "timezone": "Asia/Shanghai", "generatedAt": generated(q.now), "collectionStartedAt": r.coverage, "totals": totals, "topSegments": segments, "topSaved": saved, "topSubmissions": submitted}, nil
}
