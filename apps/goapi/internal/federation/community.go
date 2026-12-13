package federation

import (
	"context"
	"database/sql"
	"net/http"
	"sync"
	"time"
)

type DailyActivity struct {
	Contributors, Submissions, Videos int64
}

type CommunityStats struct {
	Days                    map[string]DailyActivity
	CoveredVideos, Active30 int64
}

type originStats struct {
	day    string
	height int64
	stats  CommunityStats
}

type communityReader struct {
	sync.Mutex
	dsn   string
	cache map[string]originStats
}

// Count each submission once at its first signed event. Later votes and
// withdrawals affect coverage, but do not move the original submission date.
const communitySQL = `WITH submissions AS MATERIALIZED (
 SELECT json_extract(raw,'$.body.data.uuid') AS uuid, user,
        date(json_extract(raw,'$.body.at')/1000,'unixepoch','+8 hours') AS day,
        min(seq) AS first_seq
 FROM events WHERE origin=?1 AND kind='segment' AND user!='PORT' GROUP BY uuid
), videos AS (
 SELECT min(s.day) AS day FROM submissions s
 JOIN objects o ON o.origin=?1 AND o.object='segment/'||s.uuid
 JOIN events e ON e.origin=o.origin AND e.seq=o.seq
 WHERE e.kind='segment' AND e.user!='PORT' AND json_extract(e.raw,'$.body.data.votes')>=0
 AND json_extract(e.raw,'$.body.data.video')!='' AND s.day<=?2
 GROUP BY json_extract(e.raw,'$.body.data.video')
), coverage AS (SELECT day,count(*) AS n FROM videos GROUP BY day)
SELECT s.day AS day,count(DISTINCT s.user) AS contributors,count(*) AS submissions,coalesce(c.n,0) AS videos
 FROM submissions s LEFT JOIN coverage c ON c.day=s.day WHERE s.day<=?2 GROUP BY s.day
UNION ALL SELECT '',count(DISTINCT user),0,0 FROM submissions WHERE day BETWEEN date(?2,'-29 days') AND ?2`

// Community reads only the local journal. The site already has a more precise
// snapshot for its own origin, including original submission timestamps.
func Community(ctx context.Context, mux *http.ServeMux, now time.Time) (CommunityStats, error) {
	result := CommunityStats{Days: map[string]DailyActivity{}}
	v, ok := registry.Load(mux)
	if !ok {
		return result, nil
	}
	s := v.(*service)
	day := now.UTC().Add(8 * time.Hour).Format(time.DateOnly)
	// Use a WAL reader so a large history scan never holds the sync/write lock.
	s.community.Lock()
	defer s.community.Unlock()
	err := attempt(func() {
		db := must(sql.Open("sqlite3", s.community.dsn))
		defer db.Close()
		tx := must(db.BeginTx(ctx, nil))
		defer tx.Rollback()
		blocked := s.blocked(tx)
		for _, p := range rows(tx, `SELECT url,(SELECT max(seq) FROM events WHERE origin=url) AS height FROM peers WHERE key IS NOT NULL`) {
			u := text(p["url"])
			if u == s.url || blocked[u] || p["height"] == nil {
				continue
			}
			height := number(p["height"])
			cached := s.community.cache[u]
			if cached.day != day || cached.height != height {
				stats := CommunityStats{Days: map[string]DailyActivity{}}
				for _, r := range collect(must(tx.QueryContext(ctx, communitySQL, u, day))) {
					date := text(r["day"])
					if date == "" {
						stats.Active30 = number(r["contributors"])
						continue
					}
					d := DailyActivity{number(r["contributors"]), number(r["submissions"]), number(r["videos"])}
					stats.Days[date] = d
					stats.CoveredVideos += d.Videos
				}
				cached = originStats{day, height, stats}
				s.community.cache[u] = cached
			}
			result.Active30 += cached.stats.Active30
			result.CoveredVideos += cached.stats.CoveredVideos
			for date, d := range cached.stats.Days {
				total := result.Days[date]
				total.Contributors += d.Contributors
				total.Submissions += d.Submissions
				total.Videos += d.Videos
				result.Days[date] = total
			}
		}
	})
	return result, err
}
