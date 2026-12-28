package ports

import (
	"database/sql"
	"errors"
	"net/http"
	"time"
)

func (s service) refresh(r *http.Request, p params) (result, error) {
	if p["UUID"] == nil || p["videoID"] == nil {
		return result{400, "缺少参数"}, nil
	}
	ctx := r.Context()
	id := text(p["UUID"])
	var m record
	err := m.scan(s.db.QueryRowContext(ctx, `SELECT `+columns+`,"biliDuration","ytbDuration",COALESCE("userAgent",'') FROM "portVideo" WHERE "UUID"=$1 AND `+visible, id), &m.biliDuration, &m.ytDuration, &m.agent)
	if errors.Is(err, sql.ErrNoRows) {
		return result{404, "Not Found"}, nil
	}
	if err != nil {
		return result{}, err
	}
	if m.BV != p["videoID"] {
		return result{400, "搬运视频和BV号不匹配"}, nil
	}
	if _, ok := s.cache.lock(ctx, "updatePortSegment:"+m.BV, time.Hour); !ok {
		return result{429, "已经有人刷新过啦，每小时只能刷新一次！"}, nil
	}
	d, items, err := s.sources(ctx, m.BV, m.YT)
	ok := result{200, "OK"}
	if d == nil || err != nil {
		return ok, nil
	}
	yt := s.sourceDuration(ctx, m.YT, items)
	bd, _ := d.pageDuration(m.CID)
	if yt == 0 || bd == 0 {
		return ok, nil
	}
	portHidden := false
	dirty := false
	out, err := s.transaction(ctx, m.BV, func(tx *sql.Tx) (result, error) {
		var active int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM "portVideo" WHERE "UUID"=$1 AND `+visible, id).Scan(&active); err != nil || active == 0 {
			return ok, err
		}
		dirty = true
		if !equal(bd, m.biliDuration) {
			_, err := tx.ExecContext(ctx, `UPDATE "sponsorTimes" SET hidden=2 WHERE "videoID"=$1 AND cid=$2 AND service='YouTube'`, m.BV, m.CID)
			return ok, err
		}
		if !equal(bd, m.biliDuration, yt, m.ytDuration) {
			if _, err := tx.ExecContext(ctx, `UPDATE "sponsorTimes" SET hidden=2 WHERE "portUUID"=$1 AND "videoID"=$2 AND cid=$3 AND service='YouTube'`, id, m.BV, m.CID); err != nil {
				return result{}, err
			}
			_, err := tx.ExecContext(ctx, `UPDATE "portVideo" SET hidden=2 WHERE "UUID"=$1`, id)
			portHidden = true
			return ok, err
		}
		rows, err := tx.QueryContext(ctx, `SELECT "UUID",COALESCE("ytbSegmentUUID",'') FROM "sponsorTimes" WHERE "portUUID"=$1 AND "videoID"=$2 AND cid=$3 AND service='YouTube'`, id, m.BV, m.CID)
		if err != nil {
			return result{}, err
		}
		existing := map[string][]string{}
		for rows.Next() {
			var uuid, source string
			if err := rows.Scan(&uuid, &source); err != nil {
				rows.Close()
				return result{}, err
			}
			existing[source] = append(existing[source], uuid)
		}
		if err := rows.Close(); err != nil {
			return result{}, err
		}
		if err := rows.Err(); err != nil {
			return result{}, err
		}
		sources := map[string]segment{}
		for _, i := range items {
			sources[i.UUID] = i
		}
		var missing []string
		for source := range existing {
			if _, found := sources[source]; !found {
				missing = append(missing, source)
			}
		}
		if len(missing) > 0 {
			select {
			case <-ctx.Done():
				return result{}, ctx.Err()
			case <-time.After(time.Second):
			}
			again, err := s.sponsor(ctx, m.YT, missing)
			if err != nil {
				return result{}, err
			}
			for _, i := range again {
				sources[i.UUID] = i
			}
		}
		for source, ids := range existing {
			item, found := sources[source]
			for _, uuid := range ids {
				if found {
					_, err = tx.ExecContext(ctx, `UPDATE "sponsorTimes" SET votes=$1 WHERE "UUID"=$2`, item.Votes, uuid)
				} else {
					_, err = tx.ExecContext(ctx, `UPDATE "sponsorTimes" SET hidden=2 WHERE "UUID"=$1`, uuid)
				}
				if err != nil {
					return result{}, err
				}
			}
			delete(sources, source)
		}
		now := time.Now().UnixMilli()
		for _, item := range sources {
			locked := int(number(item.Locked))
			if item.Locked == true {
				locked = 1
			}
			if err := s.saveSegment(ctx, tx, m, item, now, "", 0, item.Votes, locked, item.VideoDuration); err != nil {
				return result{}, err
			}
		}
		return ok, nil
	})
	if err == nil && dirty {
		s.cache.invalidate(ctx, m.BV, portHidden, true)
	}
	return out, err
}
