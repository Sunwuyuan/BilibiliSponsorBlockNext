package users

import (
	"context"
	"time"

	"bsb/goapi/internal/storage"
)

func (a api) reputation(ctx context.Context, id string) (float64, error) {
	const query = `SELECT COUNT(*),
 COUNT(CASE WHEN "votes"<0 AND "views">5 THEN 1 END),
 COUNT(CASE WHEN "votes"<0 AND "views">5 AND "videoID" NOT IN
   (SELECT b."videoID" FROM "sponsorTimes" b WHERE b."userID"=? AND b."votes">0
      AND b."category"=a."category" AND b."videoID"=a."videoID" LIMIT 1) THEN 1 END),
 COALESCE(SUM(CASE WHEN "timeSubmitted">1596240000000 THEN "votes" ELSE 0 END),0),
 COALESCE(SUM("locked"),0),
 COUNT(CASE WHEN "timeSubmitted"<? AND "timeSubmitted">1596240000000 AND "votes">0 THEN 1 END),
 COUNT(CASE WHEN "timeSubmitted"<? AND "timeSubmitted">1596240000000 AND "votes">0 THEN 1 END),
 COUNT(CASE WHEN "votes">0 AND EXISTS(SELECT 1 FROM "lockCategories" l WHERE l."videoID"=a."videoID"
   AND l."service"=a."service" AND l."category"=a."category") AND ("locked">0 OR NOT EXISTS(
   SELECT 1 FROM "sponsorTimes" c WHERE (c."votes">a."votes" OR c."locked">a."locked")
   AND c."videoID"=a."videoID" AND c."category"=a."category")) THEN 1 END)
 FROM "sponsorTimes" a WHERE "userID"=? AND "actionType"!='full'`
	now := time.Now()
	return storage.ReadPublic(ctx, a.db, func(ctx context.Context, db storage.ReadQueries) (float64, error) {
		var total, down, nonSelf, votes, locked, week, old, top float64
		err := db.QueryRowContext(ctx, a.bind(query), id, now.Add(-7*24*time.Hour).UnixMilli(), now.Add(-45*24*time.Hour).UnixMilli(), id).Scan(&total, &down, &nonSelf, &votes, &locked, &week, &old, &top)
		if err != nil || total < 5 {
			return 0, err
		}
		if ratio := down / total; ratio > 0.5 {
			return penalty(ratio, 0.5, 0.7), nil
		}
		if ratio := nonSelf / total; ratio > 0.3 {
			return penalty(ratio, 0.3, 0.4), nil
		}
		if votes < 5 {
			return 0, nil
		}
		voteFactor := (min(votes, 150) - 5) / 145
		lockFactor := min(locked+top, 50) / 50
		if old >= 3 {
			return voteFactor*7 + lockFactor*20, nil
		}
		if week > 3 {
			return voteFactor*2 + lockFactor*5, nil
		}
		return 0, nil
	})
}

func penalty(ratio, threshold, limit float64) float64 {
	return -0.5 - (min(ratio, limit)-threshold)/(limit-threshold)*2
}
