package site

import (
	"database/sql"
	"log"
	"net/http"
	"sort"
	"strconv"
	"strings"

	"bsb/goapi/internal/federation"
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
		records, err := activityPage(r, mux, db, query, kind, user, (page-1)*activityPageSize)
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

func activityPage(r *http.Request, mux *http.ServeMux, db *sql.DB, query, kind, user string, offset int) ([]object, error) {
	// Alias expansion applies only to public contributions, never private votes.
	var shared []object
	switch kind {
	case "submissions":
		segments, err := federation.JournalUserSegments(r.Context(), mux, user)
		if err != nil {
			return nil, err
		}
		for _, seg := range segments {
			shared = append(shared, object{
				"uuid": seg.UUID, "origin": seg.Origin, "video": seg.Video, "cid": seg.CID, "at": seg.SubmittedAt,
				"start": seg.Start, "end": seg.End, "category": label(seg.Category), "score": seg.Votes, "views": seg.Views,
			})
		}
	case "ports":
		ports, err := federation.JournalUserPorts(r.Context(), mux, user)
		if err != nil {
			return nil, err
		}
		for _, port := range ports {
			shared = append(shared, object{
				"uuid": port.UUID, "origin": port.Origin, "video": port.Video, "cid": port.CID, "at": port.SubmittedAt,
				"youtube": port.Youtube, "score": port.Votes, "start": 0,
			})
		}
	}
	// At most len(shared) local rows can shift past the page boundary.
	// Skip the guaranteed prefix even for deep pages, then merge before slicing.
	shift := min(offset, len(shared))
	limit := activityPageSize + 1 + shift
	rows, err := db.QueryContext(r.Context(), query+` LIMIT $2 OFFSET $3`, user, limit, offset-shift)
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
	if err := rows.Err(); err != nil || len(shared) == 0 {
		return records, err
	}
	// Equal timestamps retain the local database's ordering first, then journal UUIDs.
	sort.Slice(shared, func(i, j int) bool { return shared[i]["uuid"].(string) < shared[j]["uuid"].(string) })
	records = append(records, shared...)
	sort.SliceStable(records, func(i, j int) bool { return records[i]["at"].(int64) > records[j]["at"].(int64) })
	page := records[shift:min(limit, len(records))]
	return page, fillJournalVideoInfo(r, db, page)
}

// The journal only carries video identifiers. Look up titles for the returned
// page in one local query, matching the exact part just like the local join.
func fillJournalVideoInfo(r *http.Request, db *sql.DB, page []object) error {
	var p predicates
	wanted := map[[2]string][]object{}
	for _, row := range page {
		if row["origin"] == nil {
			continue
		}
		key := [2]string{row["video"].(string), row["cid"].(string)}
		if len(wanted[key]) == 0 {
			p.add(`("videoID"=` + p.bind(key[0]) + ` AND cid=` + p.bind(key[1]) + `)`)
		}
		wanted[key] = append(wanted[key], row)
	}
	if len(wanted) == 0 {
		return nil
	}
	rows, err := db.QueryContext(r.Context(), `SELECT "videoID",cid,substr(title,1,300),part FROM "videoInfo" WHERE `+strings.Join(p.clauses, " OR "), p.args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var video, cid, title string
		var part int
		if err := rows.Scan(&video, &cid, &title, &part); err != nil {
			return err
		}
		for _, row := range wanted[[2]string{video, cid}] {
			row["title"], row["part"] = title, part
		}
	}
	return rows.Err()
}
