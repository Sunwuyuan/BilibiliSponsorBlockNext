package ports

import (
	"context"
	"database/sql"
	"time"
)

func reputation(ctx context.Context, tx *sql.Tx, user string) (float64, error) {
	const q = `SELECT COUNT(*), COUNT(CASE WHEN votes<0 AND views>5 THEN 1 END),
 COUNT(CASE WHEN votes<0 AND views>5 AND NOT EXISTS (SELECT 1 FROM "sponsorTimes" b WHERE b."userID"=a."userID" AND b.votes>0 AND b.category=a.category AND b."videoID"=a."videoID") THEN 1 END),
 COALESCE(SUM(CASE WHEN "timeSubmitted">1596240000000 THEN votes ELSE 0 END),0),COALESCE(SUM(locked),0),
 COUNT(CASE WHEN "timeSubmitted"<$1 AND "timeSubmitted">1596240000000 AND votes>0 THEN 1 END),
 COUNT(CASE WHEN "timeSubmitted"<$2 AND "timeSubmitted">1596240000000 AND votes>0 THEN 1 END),
 COUNT(CASE WHEN votes>0 AND EXISTS (SELECT 1 FROM "lockCategories" l WHERE l."videoID"=a."videoID" AND l.service=a.service AND l.category=a.category) AND (locked>0 OR NOT EXISTS(SELECT 1 FROM "sponsorTimes" c WHERE (c.votes>a.votes OR c.locked>a.locked) AND c."videoID"=a."videoID" AND c.category=a.category)) THEN 1 END)
 FROM "sponsorTimes" a WHERE "userID"=$3 AND "actionType"!='full'`
	var total, down, nonSelf, votes, locked, week, old, top float64
	now := time.Now()
	err := tx.QueryRowContext(ctx, q, now.Add(-7*24*time.Hour).UnixMilli(), now.Add(-45*24*time.Hour).UnixMilli(), user).Scan(&total, &down, &nonSelf, &votes, &locked, &week, &old, &top)
	if err != nil || total < 5 {
		return 0, err
	}
	if ratio := down / total; ratio > .5 {
		return -.5 - (min(ratio, .7)-.5)*10, nil
	}
	if ratio := nonSelf / total; ratio > .3 {
		return -.5 - (min(ratio, .4)-.3)*20, nil
	}
	if votes < 5 {
		return 0, nil
	}
	vf := (min(votes, 150) - 5) / 145
	lf := min(locked+top, 50) / 50
	if old >= 3 {
		return vf*7 + lf*20, nil
	}
	if week > 3 {
		return vf*2 + lf*5, nil
	}
	return 0, nil
}
