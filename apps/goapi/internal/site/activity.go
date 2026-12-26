package site

import (
	"database/sql"
	"log"
	"net/http"
	"strconv"

	"bsb/goapi/internal/identity"
)

const activityPageSize = 20

// Read the account from the verified request only. A public profile or a
// federation alias is not authority to read another principal's ballots.
func registerActivity(mux *http.ServeMux, db *sql.DB, postgres bool) {
	private, voteOrder := "privateDB.", "v.rowid"
	if postgres {
		private, voteOrder = "private.", "v.id"
	}
	mux.HandleFunc("POST /api/myActivity", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "private, no-store")
		w.Header().Set("Cloudflare-CDN-Cache-Control", "no-store")
		user := identity.FederationUser(r.Context())
		if user == "" {
			http.Error(w, "authentication required", 401)
			return
		}
		q := r.URL.Query()
		page, err := strconv.Atoi(q.Get("page"))
		kind := q.Get("kind")
		query := activityQuery(kind, private, voteOrder)
		if err != nil || page < 1 || page > 100000 || query == "" || len(q) != 2 || len(q["kind"]) != 1 || len(q["page"]) != 1 {
			http.Error(w, "invalid activity query", 400)
			return
		}
		records, err := activityRows(r, db, query, user, (page-1)*activityPageSize)
		if err != nil {
			log.Printf("site activity: %v", err)
			http.Error(w, "activity unavailable", 500)
			return
		}
		more := len(records) > activityPageSize
		if more {
			records = records[:activityPageSize]
		}
		send(w, 200, object{"user": user, "records": records, "more": more})
	})
}

func activityQuery(kind, private, voteOrder string) string {
	const info = `coalesce(substr(i.title,1,300),''),coalesce(i.part,0),`
	const segment = `SELECT s."UUID",s."videoID",` + info + `s."startTime",s."endTime",s.category,s.votes,s.views,s.hidden,s."shadowHidden",'',`
	const port = `SELECT s."UUID",s."bvID",` + info + `0,0,'',s.votes,0,s.hidden,0,s."ytbID",`
	const segmentInfo = ` LEFT JOIN "videoInfo" i ON i."videoID"=s."videoID" AND i.cid=s.cid `
	const portInfo = ` LEFT JOIN "videoInfo" i ON i."videoID"=s."bvID" AND i.cid=s.cid `
	const own = ` WHERE s."userID"=$1 ORDER BY s."timeSubmitted" DESC,s."UUID"`
	switch kind {
	case "submissions":
		return segment + `s."timeSubmitted",-1,'' FROM "sponsorTimes" s` + segmentInfo + own
	case "votes":
		// No timestamp is recorded for segment votes. Use the original choice before vote weighting.
		return segment + `0,CASE WHEN v."originalType" IN (0,1) THEN v."originalType" WHEN v.type=1 THEN 1 ELSE 0 END,''
            FROM ` + private + `votes v JOIN "sponsorTimes" s ON s."UUID"=v."UUID"` + segmentInfo + `
            WHERE v."normalUserID"=$1 AND v.type<>20 ORDER BY ` + voteOrder + ` DESC,s."UUID"`
	case "categories":
		return segment + `v."timeSubmitted",-1,v.category FROM ` + private + `"categoryVotes" v
            JOIN "sponsorTimes" s ON s."UUID"=v."UUID"` + segmentInfo + `
            WHERE v."userID"=$1 ORDER BY v."timeSubmitted" DESC,s."UUID"`
	case "ports":
		return port + `s."timeSubmitted",-1,'' FROM "portVideo" s` + portInfo + own
	case "portVotes":
		return port + `v."timeSubmitted",CASE WHEN v.type=1 THEN 1 ELSE 0 END,'' FROM ` + private + `"portVideoVotes" v
            JOIN "portVideo" s ON s."UUID"=v."UUID"` + portInfo + `
            WHERE v."userID"=$1 AND v.type<>20 ORDER BY v."timeSubmitted" DESC,s."UUID"`
	}
	return ""
}

func activityRows(r *http.Request, db *sql.DB, query, user string, offset int) ([]object, error) {
	rows, err := db.QueryContext(r.Context(), query+` LIMIT $2 OFFSET $3`, user, activityPageSize+1, offset)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	records := make([]object, 0, activityPageSize+1)
	for rows.Next() {
		var id, video, title, category, youtube, suggestion string
		var start, end float64
		var part, votes, views, hidden, shadow, at, choice int64
		if err := rows.Scan(&id, &video, &title, &part, &start, &end, &category, &votes, &views, &hidden, &shadow, &youtube, &at, &choice, &suggestion); err != nil {
			return nil, err
		}
		records = append(records, object{
			"uuid": id, "video": video, "title": title, "part": part, "youtube": youtube,
			"start": start, "end": end, "category": label(category), "score": votes, "views": views,
			"hidden": hidden != 0 || shadow != 0, "at": at, "choice": choice, "suggestion": label(suggestion),
		})
	}
	return records, rows.Err()
}
