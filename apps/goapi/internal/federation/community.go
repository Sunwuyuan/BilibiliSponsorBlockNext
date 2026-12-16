package federation

import (
	"context"
	"database/sql"
	"fmt"
	"maps"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"bsb/goapi/internal/storage"
)

type DailyActivity struct {
	Contributors, Submissions, Videos int64
}

type CommunityStats struct {
	Days                 map[string]DailyActivity
	CoveredVideos        int64
	Active30             int64
	Active24h            int64
	ActiveToday          int64
	Contributors         int64
	TotalContributorsAll int64
	TotalSubmissions     int64
	CommunitySubmissions int64
}

type originStats struct {
	day    string
	height int64
	stats  CommunityStats
}

type communityReader struct {
	sync.Mutex
	dsn         string
	cache       map[string]originStats
	fingerprint string
	merged      CommunityStats
}

func cloneCommunityStats(src CommunityStats) CommunityStats {
	out := src
	out.Days = make(map[string]DailyActivity, len(src.Days))
	maps.Copy(out.Days, src.Days)
	return out
}

type localUserActivity struct {
	present      bool
	hasSubmitted bool
	maxSubmitted int64
}

func (s *service) existingLocalUserActivity(ctx context.Context, users []string) (map[string]localUserActivity, error) {
	result := map[string]localUserActivity{}
	if s.app == nil || len(users) == 0 {
		return result, nil
	}
	unique := make([]string, 0, len(users))
	seen := map[string]bool{}
	for _, u := range users {
		if u != "" && !seen[u] {
			seen[u] = true
			unique = append(unique, u)
		}
	}
	if len(unique) == 0 {
		return result, nil
	}
	_, err := storage.ReadPublic(ctx, s.app, func(ctx context.Context, q storage.ReadQueries) (struct{}, error) {
		hasTimeCol := s.pg
		if !s.pg {
			if cols, cErr := q.QueryContext(ctx, `PRAGMA table_info("sponsorTimes")`); cErr == nil {
				for cols.Next() {
					var cid int
					var name, ctype string
					var notnull int
					var dflt any
					var pk int
					if cols.Scan(&cid, &name, &ctype, &notnull, &dflt, &pk) == nil && name == "timeSubmitted" {
						hasTimeCol = true
					}
				}
				cols.Close()
			}
		}
		for start := 0; start < len(unique); start += 256 {
			batch := unique[start:min(len(unique), start+256)]
			args := make([]any, len(batch))
			marks := make([]string, len(batch))
			for i, u := range batch {
				args[i] = u
				marks[i] = fmt.Sprintf("$%d", i+1)
			}
			inClause := strings.Join(marks, ",")
			if hasTimeCol {
				rs, qErr := q.QueryContext(ctx, `SELECT "userID", COALESCE(MAX("timeSubmitted"), 0), COALESCE(MAX(CASE WHEN "timeSubmitted" > 0 THEN 1 ELSE 0 END), 0) FROM "sponsorTimes" WHERE "userID" IN (`+inClause+`) GROUP BY "userID"`, args...)
				if qErr != nil {
					return struct{}{}, qErr
				}
				for rs.Next() {
					var uid string
					var maxTs int64
					var pos int
					if sErr := rs.Scan(&uid, &maxTs, &pos); sErr != nil {
						rs.Close()
						return struct{}{}, sErr
					}
					result[uid] = localUserActivity{present: true, hasSubmitted: pos > 0, maxSubmitted: maxTs}
				}
				rErr := rs.Err()
				rs.Close()
				if rErr != nil {
					return struct{}{}, rErr
				}
				continue
			}
			rs, qErr := q.QueryContext(ctx, `SELECT DISTINCT "userID" FROM "sponsorTimes" WHERE "userID" IN (`+inClause+`)`, args...)
			if qErr != nil {
				return struct{}{}, qErr
			}
			for rs.Next() {
				var uid string
				if sErr := rs.Scan(&uid); sErr != nil {
					rs.Close()
					return struct{}{}, sErr
				}
				result[uid] = localUserActivity{present: true, hasSubmitted: true}
			}
			rErr := rs.Err()
			rs.Close()
			if rErr != nil {
				return struct{}{}, rErr
			}
		}
		return struct{}{}, nil
	})
	return result, err
}

func (s *service) existingLocalCoveredVideos(ctx context.Context, videos []string) (map[string]bool, error) {
	covered := map[string]bool{}
	if s.app == nil || len(videos) == 0 {
		return covered, nil
	}
	unique := make([]string, 0, len(videos))
	seen := map[string]bool{}
	for _, v := range videos {
		if v != "" && !seen[v] {
			seen[v] = true
			unique = append(unique, v)
		}
	}
	if len(unique) == 0 {
		return covered, nil
	}
	_, err := storage.ReadPublic(ctx, s.app, func(ctx context.Context, q storage.ReadQueries) (struct{}, error) {
		for start := 0; start < len(unique); start += 256 {
			batch := unique[start:min(len(unique), start+256)]
			args := make([]any, len(batch))
			marks := make([]string, len(batch))
			for i, v := range batch {
				args[i] = v
				marks[i] = fmt.Sprintf("$%d", i+1)
			}
			rs, err := q.QueryContext(ctx, `SELECT DISTINCT "videoID" FROM "sponsorTimes" WHERE "videoID" IN (`+strings.Join(marks, ",")+`) AND hidden=0 AND "shadowHidden"=0 AND votes>=0 AND "userID"<>'PORT'`, args...)
			if err != nil {
				return struct{}{}, err
			}
			for rs.Next() {
				var vid string
				if err := rs.Scan(&vid); err != nil {
					rs.Close()
					return struct{}{}, err
				}
				covered[vid] = true
			}
			if err := rs.Err(); err != nil {
				rs.Close()
				return struct{}{}, err
			}
			rs.Close()
		}
		return struct{}{}, nil
	})
	return covered, err
}

// Community reads the local journal across all unblocked remote peers, deduplicating
// shared pre-fork UUIDs, covered videos, and bound user accounts against local state.
func Community(ctx context.Context, mux *http.ServeMux, now time.Time) (CommunityStats, error) {
	result := CommunityStats{Days: map[string]DailyActivity{}}
	v, ok := registry.Load(mux)
	if !ok {
		return result, nil
	}
	s := v.(*service)
	nowMs := now.UnixMilli()
	day := now.UTC().Add(8 * time.Hour).Format(time.DateOnly)
	windowStart := now.UTC().Add(8 * time.Hour).AddDate(0, 0, -29).Format(time.DateOnly)

	s.community.Lock()
	defer s.community.Unlock()
	err := attempt(func() {
		db := must(s.readDB())
		tx := must(db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true}))
		defer tx.Rollback()
		idx := s.loadIdentityIndex(tx)
		var fp strings.Builder
		fp.WriteString(day)
		fp.WriteByte('|')
		fp.WriteString(strconv.FormatInt(now.Unix()/300, 10))
		fp.WriteByte('|')
		fp.WriteString(strconv.FormatInt(number(last(tx, s.url)["seq"]), 10))
		var activePeers []any
		for _, p := range rows(tx, `SELECT url,(SELECT max(seq) FROM events WHERE origin=url) AS height FROM peers WHERE key IS NOT NULL ORDER BY url`) {
			u := text(p["url"])
			if u == s.url || idx.blocked[u] || p["height"] == nil {
				continue
			}
			fp.WriteByte('|')
			fp.WriteString(u)
			fp.WriteByte(':')
			fp.WriteString(strconv.FormatInt(number(p["height"]), 10))
			activePeers = append(activePeers, u)
		}
		// Include policy/binding state in cache fingerprint.
		fp.WriteByte('|')
		fp.WriteString(strconv.FormatInt(number(first(tx, "SELECT COUNT(*) AS n FROM derived_links")["n"]), 10))
		stateKey := fp.String()
		if len(activePeers) == 0 {
			s.community.fingerprint = stateKey
			s.community.merged = CommunityStats{Days: map[string]DailyActivity{}}
			return
		}
		if s.community.fingerprint == stateKey && s.community.merged.Days != nil {
			result = cloneCommunityStats(s.community.merged)
			return
		}

		// Pull all remote segment objects (including PORT and later-withdrawn submissions) from active peers,
		// immediately excluding UUIDs present in the local origin's journal objects.
		args := append([]any{s.url}, activePeers...)
		rawRows := collect(must(tx.QueryContext(ctx, `SELECT origin,uuid,user,video,votes,submitted_at,active
			FROM fed_segments
			WHERE (action!='' OR category!='' OR video!='')
			AND NOT EXISTS (SELECT 1 FROM objects l WHERE l.origin=? AND l.object='segment/'||fed_segments.uuid)
			AND origin IN (`+marks(len(activePeers))+`)`, args...)))
		if len(rawRows) == 0 {
			s.community.fingerprint = stateKey
			s.community.merged = CommunityStats{Days: map[string]DailyActivity{}}
			return
		}

		type subEntry struct {
			user        string
			isPort      bool
			submittedAt int64
			day         string
			activeValid bool
			activeCover bool
			video       string
		}
		byUUID := map[string]subEntry{}
		var candidateUUIDs []string
		for _, r := range rawRows {
			id := text(r["uuid"])
			rawUser := text(r["user"])
			isPort := rawUser == "PORT"
			subAt := number(r["submitted_at"])
			d := time.UnixMilli(subAt).UTC().Add(8 * time.Hour).Format(time.DateOnly)
			canon := rawUser
			if !isPort {
				canon = idx.canonical(rawUser)
			}
			vid := text(r["video"])
			validSeg := number(r["active"]) == 1 && number(r["votes"]) >= 0
			covers := validSeg && !isPort && vid != ""
			cur, exists := byUUID[id]
			if !exists {
				candidateUUIDs = append(candidateUUIDs, id)
				byUUID[id] = subEntry{user: canon, isPort: isPort, submittedAt: subAt, day: d, activeValid: validSeg, activeCover: covers, video: vid}
				continue
			}
			if subAt < cur.submittedAt {
				cur.submittedAt = subAt
				cur.day = d
				cur.user = canon
				cur.isPort = isPort
			}
			if validSeg {
				cur.activeValid = true
			}
			if covers {
				cur.activeCover = true
				cur.video = vid
			}
			byUUID[id] = cur
		}

		localUUIDs := must(s.existingLocalTableUUIDs(ctx, "sponsorTimes", candidateUUIDs))

		videoMinDay := map[string]string{}
		var candidateVideos []string
		daySubmissions := map[string]int64{}
		dayContributors := map[string]map[string]bool{}
		remoteCanonUsers := map[string]bool{}
		remoteAllUsers := map[string]bool{}
		active30Users := map[string]bool{}
		active24hUsers := map[string]bool{}
		activeTodayUsers := map[string]bool{}
		var totalValidSubmissions int64
		var communitySubmissions int64

		for id, sub := range byUUID {
			if localUUIDs[id] {
				continue
			}
			if sub.activeValid {
				totalValidSubmissions++
			}
			remoteAllUsers[sub.user] = true
			if sub.isPort {
				continue
			}
			if sub.submittedAt > 0 {
				remoteCanonUsers[sub.user] = true
			}
			if sub.submittedAt > nowMs-86400000 && sub.submittedAt <= nowMs {
				active24hUsers[sub.user] = true
			}
			if sub.day > day {
				continue
			}
			communitySubmissions++
			daySubmissions[sub.day]++
			if dayContributors[sub.day] == nil {
				dayContributors[sub.day] = map[string]bool{}
			}
			dayContributors[sub.day][sub.user] = true
			if sub.day == day {
				activeTodayUsers[sub.user] = true
			}
			if sub.day >= windowStart && sub.day <= day {
				active30Users[sub.user] = true
			}
			if sub.activeCover {
				prev, seen := videoMinDay[sub.video]
				if !seen {
					candidateVideos = append(candidateVideos, sub.video)
					videoMinDay[sub.video] = sub.day
				} else if sub.day < prev {
					videoMinDay[sub.video] = sub.day
				}
			}
		}

		localCoveredDB := must(s.existingLocalCoveredVideos(ctx, candidateVideos))

		// Expand all remote users through identity equivalence to check local PostgreSQL/SQLite activity.
		var queryUserIDs []string
		canonToExpanded := map[string][]string{}
		for u := range remoteAllUsers {
			if u == "PORT" {
				canonToExpanded[u] = []string{"PORT"}
				queryUserIDs = append(queryUserIDs, "PORT")
				continue
			}
			_, eq := idx.expand(u)
			canonToExpanded[u] = eq
			queryUserIDs = append(queryUserIDs, eq...)
		}
		localActByID := must(s.existingLocalUserActivity(ctx, queryUserIDs))
		mergedLocalUser := func(canon string) localUserActivity {
			var agg localUserActivity
			for _, id := range canonToExpanded[canon] {
				a := localActByID[id]
				if a.present {
					agg.present = true
				}
				if a.hasSubmitted {
					agg.hasSubmitted = true
				}
				if a.maxSubmitted > agg.maxSubmitted {
					agg.maxSubmitted = a.maxSubmitted
				}
			}
			return agg
		}

		var newContributors int64
		for u := range remoteCanonUsers {
			if !mergedLocalUser(u).hasSubmitted {
				newContributors++
			}
		}
		var newContributorsAll int64
		for u := range remoteAllUsers {
			if !mergedLocalUser(u).present {
				newContributorsAll++
			}
		}
		var dedupActive30 int64
		for u := range active30Users {
			a := mergedLocalUser(u)
			if a.maxSubmitted > 0 {
				localMaxDay := time.UnixMilli(a.maxSubmitted).UTC().Add(8 * time.Hour).Format(time.DateOnly)
				if localMaxDay >= windowStart && localMaxDay <= day {
					continue
				}
			}
			dedupActive30++
		}
		var dedupActive24h int64
		for u := range active24hUsers {
			a := mergedLocalUser(u)
			if a.maxSubmitted > nowMs-86400000 && a.maxSubmitted <= nowMs {
				continue
			}
			dedupActive24h++
		}
		var dedupActiveToday int64
		for u := range activeTodayUsers {
			a := mergedLocalUser(u)
			if a.maxSubmitted > 0 {
				localMaxDay := time.UnixMilli(a.maxSubmitted).UTC().Add(8 * time.Hour).Format(time.DateOnly)
				if localMaxDay == day {
					continue
				}
			}
			dedupActiveToday++
		}

		dayVideos := map[string]int64{}
		var totalCovered int64
		for vid, minDay := range videoMinDay {
			if localCoveredDB[vid] {
				continue
			}
			dayVideos[minDay]++
			totalCovered++
		}

		computed := CommunityStats{
			Days:                 map[string]DailyActivity{},
			CoveredVideos:        totalCovered,
			Active30:             dedupActive30,
			Active24h:            dedupActive24h,
			ActiveToday:          dedupActiveToday,
			Contributors:         newContributors,
			TotalContributorsAll: newContributorsAll,
			TotalSubmissions:     totalValidSubmissions,
			CommunitySubmissions: communitySubmissions,
		}
		for d, subs := range daySubmissions {
			computed.Days[d] = DailyActivity{
				Contributors: int64(len(dayContributors[d])),
				Submissions:  subs,
				Videos:       dayVideos[d],
			}
		}
		for d, vids := range dayVideos {
			if _, ok := computed.Days[d]; !ok {
				computed.Days[d] = DailyActivity{Videos: vids}
			}
		}

		s.community.fingerprint = stateKey
		s.community.merged = computed
		result = cloneCommunityStats(computed)
	})
	return result, err
}
