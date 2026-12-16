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
	dsn         string
	cache       map[string]originStats
	fingerprint string
	merged      CommunityStats
}

func cloneCommunityStats(src CommunityStats) CommunityStats {
	out := CommunityStats{
		Days:          make(map[string]DailyActivity, len(src.Days)),
		CoveredVideos: src.CoveredVideos,
		Active30:      src.Active30,
	}
	maps.Copy(out.Days, src.Days)
	return out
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

		// Pull all remote segment objects (including later-withdrawn submissions) from active peers,
		// immediately excluding UUIDs present in the local origin's materialized journal.
		args := append([]any{s.url}, activePeers...)
		rawRows := collect(must(tx.QueryContext(ctx, `SELECT origin,uuid,user,video,votes,submitted_at,active
			FROM fed_segments
			WHERE user!='PORT' AND (action!='' OR category!='' OR video!='')
			AND NOT EXISTS (SELECT 1 FROM fed_segments l WHERE l.origin=? AND l.uuid=fed_segments.uuid)
			AND origin IN (`+marks(len(activePeers))+`)`, args...)))
		if len(rawRows) == 0 {
			s.community.fingerprint = stateKey
			s.community.merged = CommunityStats{Days: map[string]DailyActivity{}}
			return
		}

		type subEntry struct {
			user        string
			submittedAt int64
			day         string
			activeCover bool
			video       string
		}
		byUUID := map[string]subEntry{}
		var candidateUUIDs []string
		for _, r := range rawRows {
			id := text(r["uuid"])
			subAt := number(r["submitted_at"])
			d := time.UnixMilli(subAt).UTC().Add(8 * time.Hour).Format(time.DateOnly)
			if d > day {
				continue
			}
			canon := idx.canonical(text(r["user"]))
			vid := text(r["video"])
			covers := number(r["active"]) == 1 && number(r["votes"]) >= 0 && vid != ""
			cur, exists := byUUID[id]
			if !exists {
				candidateUUIDs = append(candidateUUIDs, id)
				byUUID[id] = subEntry{user: canon, submittedAt: subAt, day: d, activeCover: covers, video: vid}
				continue
			}
			if subAt < cur.submittedAt {
				cur.submittedAt = subAt
				cur.day = d
				cur.user = canon
			}
			if covers {
				cur.activeCover = true
				cur.video = vid
			}
			byUUID[id] = cur
		}

		localUUIDs := must(s.existingLocalTableUUIDs(ctx, "sponsorTimes", candidateUUIDs))

		// Collect candidate covered videos not already covered in local origin's fed_segments.
		localJournalCovered := map[string]bool{}
		for _, r := range collect(must(tx.QueryContext(ctx, `SELECT DISTINCT video FROM fed_segments WHERE origin=? AND active=1 AND votes>=0 AND user!='PORT' AND video!=''`, s.url))) {
			localJournalCovered[text(r["video"])] = true
		}
		videoMinDay := map[string]string{}
		var candidateVideos []string
		daySubmissions := map[string]int64{}
		dayContributors := map[string]map[string]bool{}
		active30Users := map[string]bool{}

		for id, sub := range byUUID {
			if localUUIDs[id] {
				continue
			}
			daySubmissions[sub.day]++
			if dayContributors[sub.day] == nil {
				dayContributors[sub.day] = map[string]bool{}
			}
			dayContributors[sub.day][sub.user] = true
			if sub.day >= windowStart && sub.day <= day {
				active30Users[sub.user] = true
			}
			if sub.activeCover && !localJournalCovered[sub.video] {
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
			Days:          map[string]DailyActivity{},
			CoveredVideos: totalCovered,
			Active30:      int64(len(active30Users)),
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
