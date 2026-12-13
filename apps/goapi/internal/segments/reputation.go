package segments

import (
	"context"
	"math"
	"strconv"
	"strings"
	"time"

	"bsb/goapi/internal/cache"
	"bsb/goapi/internal/storage"
)

const reputationKey = "reputation.v1.user."

func (a api) loadReputations(ctx context.Context, items []segment, scores map[string]float64) {
	var missing []string
	enabled := cache.FromContext(ctx).Enabled()
	for i := range items {
		user := items[i].user
		if _, seen := scores[user]; seen || user == "" {
			continue
		}
		var metrics map[string]float64
		if enabled && cachedRead(ctx, reputationKey+user, &metrics) {
			scores[user] = reputationScore(metrics)
			continue
		}
		scores[user] = 0
		missing = append(missing, user)
	}
	// Bound the number of SQL parameters on heavily contested videos.
	for len(missing) > 0 && ctx.Err() == nil {
		n := min(64, len(missing))
		batch, err := a.reputationBatch(ctx, missing[:n])
		if err != nil {
			return
		}
		for user, metrics := range batch {
			scores[user] = reputationScore(metrics)
			if enabled {
				cachedWrite(ctx, reputationKey+user, metrics, a.cacheTTL)
			}
		}
		missing = missing[n:]
	}
}

func (a api) reputationBatch(ctx context.Context, users []string) (map[string]map[string]float64, error) {
	now := time.Now()
	args := make([]any, 2, 2+len(users))
	args[0], args[1] = now.Add(-7*24*time.Hour).UnixMilli(), now.Add(-45*24*time.Hour).UnixMilli()
	var params strings.Builder
	for i, user := range users {
		if i != 0 {
			params.WriteByte(',')
		}
		params.WriteByte('$')
		params.WriteString(strconv.Itoa(i + 3))
		args = append(args, user)
	}
	return storage.ReadPublic(ctx, a.db, func(ctx context.Context, q storage.ReadQueries) (map[string]map[string]float64, error) {
		rows, err := q.QueryContext(ctx, `SELECT a."userID",count(*),
 sum(CASE WHEN votes<0 AND views>5 THEN 1 ELSE 0 END),
 sum(CASE WHEN votes<0 AND views>5 AND NOT EXISTS (SELECT 1 FROM "sponsorTimes" b WHERE b."userID"=a."userID" AND b.votes>0 AND b.category=a.category AND b."videoID"=a."videoID") THEN 1 ELSE 0 END),
 sum(CASE WHEN "timeSubmitted">1596240000000 THEN votes ELSE 0 END),sum(locked),
 sum(CASE WHEN "timeSubmitted"<$1 AND "timeSubmitted">1596240000000 AND votes>0 THEN 1 ELSE 0 END),
 sum(CASE WHEN "timeSubmitted"<$2 AND "timeSubmitted">1596240000000 AND votes>0 THEN 1 ELSE 0 END),
 sum(CASE WHEN votes>0 AND EXISTS (SELECT 1 FROM "lockCategories" l WHERE l."videoID"=a."videoID" AND l.service=a.service AND l.category=a.category)
 AND (locked>0 OR NOT EXISTS (SELECT 1 FROM "sponsorTimes" c WHERE (c.votes>a.votes OR c.locked>a.locked) AND c."videoID"=a."videoID" AND c.category=a.category)) THEN 1 ELSE 0 END)
 FROM "sponsorTimes" a WHERE a."userID" IN (`+params.String()+`) AND "actionType"<>'full' GROUP BY a."userID"`, args...)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		result := make(map[string]map[string]float64, len(users))
		for rows.Next() {
			var user string
			var total, down, nonSelf, voted, locked, semiOld, oldVotes, bestLocked float64
			err := rows.Scan(&user, &total, &down, &nonSelf, &voted, &locked, &semiOld, &oldVotes, &bestLocked)
			if err != nil {
				return nil, err
			}
			result[user] = map[string]float64{"totalSubmissions": total, "downvotedSubmissions": down, "nonSelfDownvotedSubmissions": nonSelf, "votedSum": voted, "lockedSum": locked, "semiOldUpvotedSubmissions": semiOld, "oldUpvotedSubmissions": oldVotes, "mostUpvotedInLockedVideoSum": bestLocked}
		}
		return result, rows.Err()
	})
}

// Zero leaves the score captured at submission in effect.
func reputationScore(metrics map[string]float64) float64 {
	total, down, nonSelf := metrics["totalSubmissions"], metrics["downvotedSubmissions"], metrics["nonSelfDownvotedSubmissions"]
	voted, locked := metrics["votedSum"], metrics["lockedSum"]
	semiOld, oldVotes, bestLocked := metrics["semiOldUpvotedSubmissions"], metrics["oldUpvotedSubmissions"], metrics["mostUpvotedInLockedVideoSum"]
	if total < 5 {
		return 0
	}
	if ratio := down / total; ratio > 0.5 {
		return -0.5 - (math.Min(ratio, 0.7)-0.5)*10
	}
	if ratio := nonSelf / total; ratio > 0.3 {
		return -0.5 - (math.Min(ratio, 0.4)-0.3)*20
	}
	if voted < 5 {
		return 0
	}
	voteScore := (math.Min(voted, 150) - 5) / 145
	lockScore := math.Min(locked+bestLocked, 50) / 50
	if oldVotes >= 3 {
		return voteScore*7 + lockScore*20
	}
	if semiOld > 3 {
		return voteScore*2 + lockScore*5
	}
	return 0
}
