package votes

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"time"

	"bsb/goapi/internal/cache"
	"bsb/goapi/internal/federation"
)

type segment struct {
	video, cid, service, category, action, owner, digest string
	score, locked                                        int
	submitted                                            int64
	duration                                             float64
}
type voteTx struct {
	*sql.Tx
	ctx context.Context
	*service
}

func (t voteTx) row(q string, args ...any) *sql.Row { return t.QueryRowContext(t.ctx, q, args...) }
func (t voteTx) exec(q string, args ...any) error {
	_, err := t.ExecContext(t.ctx, q, args...)
	return err
}
func (t voteTx) exists(q string, args ...any) (bool, error) {
	var value bool
	err := t.row(`SELECT EXISTS(`+q+`)`, args...).Scan(&value)
	return value, err
}
func (t voteTx) vip(user string) (bool, error) {
	return t.exists(`SELECT 1 FROM "vipUsers" WHERE "userID"=$1`, user)
}
func (h *service) cast(ctx context.Context, b ballot) (result, error) {
	unlock, acquired := lock(ctx, b)
	if !acquired {
		return result{429, "Vote already in progress"}, nil
	}
	defer unlock()
	var video string
	var vip bool
	err := h.db.QueryRowContext(ctx, `SELECT "videoID",EXISTS(SELECT 1 FROM "vipUsers" WHERE "userID"=$1) FROM "sponsorTimes" WHERE "UUID"=$2`, b.actor, b.id).Scan(&video, &vip)
	if errors.Is(err, sql.ErrNoRows) {
		if remote, fErr := federation.SegmentByUUID(ctx, h.mux, b.id); fErr == nil && remote != nil {
			sub := remote.SubmittedAt
			if sub <= 0 {
				sub = time.Now().UnixMilli()
			}
			_, _ = h.db.ExecContext(ctx, `INSERT INTO "sponsorTimes" ("videoID",cid,"startTime","endTime",votes,locked,"UUID","userID","timeSubmitted",views,category,"actionType",service,"videoDuration",hidden,reputation,"shadowHidden","hashedVideoID","userAgent",description) VALUES ($1,$2,$3,$4,$5,0,$6,$7,$8,0,$9,$10,'YouTube',0,0,0,0,$11,'','') ON CONFLICT ("UUID") DO NOTHING`,
				remote.Video, remote.CID, remote.Start, remote.End, remote.Votes, remote.UUID, remote.User, sub, remote.Category, remote.Action, remote.VideoHash)
			err = h.db.QueryRowContext(ctx, `SELECT "videoID",EXISTS(SELECT 1 FROM "vipUsers" WHERE "userID"=$1) FROM "sponsorTimes" WHERE "UUID"=$2`, b.actor, b.id).Scan(&video, &vip)
		}
	}
	if errors.Is(err, sql.ErrNoRows) {
		return result{404, ""}, nil
	}
	if err != nil {
		return result{}, err
	}
	store := cache.FromContext(ctx)
	channelBytes, _ := store.Get(ctx, "vip.temp."+b.actor)
	channel := string(channelBytes)
	metadataKey := "video.detail.v2.videoID." + video
	var cached struct {
		AuthorID string `json:"authorId"`
	}
	if channel != "" {
		if raw, err := store.Get(ctx, metadataKey); err == nil {
			_ = json.Unmarshal(raw, &cached)
		}
	}
	freshDuration := b.category == "" && (vip && b.kind == 1 || b.kind == 0)
	if freshDuration {
		_ = store.Invalidate(ctx, metadataKey)
	}
	var details videoDetails
	if channel != "" && cached.AuthorID == "" || freshDuration {
		details = h.details(ctx, video)
	}
	tx, err := h.db.BeginTx(ctx, nil)
	if err != nil {
		return result{}, err
	}
	defer tx.Rollback()
	t := voteTx{tx, ctx, h}
	q := `SELECT "videoID",COALESCE(cid,''),service,category,"actionType","userID",COALESCE("hashedVideoID",''),votes,locked,"timeSubmitted",COALESCE("videoDuration",0) FROM "sponsorTimes" WHERE "UUID"=$1`
	if h.pg {
		q += ` FOR UPDATE`
	}
	var s segment
	err = t.row(q, b.id).Scan(&s.video, &s.cid, &s.service, &s.category, &s.action, &s.owner, &s.digest, &s.score, &s.locked, &s.submitted, &s.duration)
	if errors.Is(err, sql.ErrNoRows) {
		return result{404, ""}, nil
	}
	if err != nil {
		return result{}, err
	}
	if video != s.video {
		details = videoDetails{}
		cached.AuthorID = ""
	}
	b.vip, err = t.vip(b.actor)
	if err != nil {
		return result{}, err
	}
	if cached.AuthorID == "" {
		cached.AuthorID = details.author
	}
	b.temp = channel != "" && channel == cached.AuthorID
	b.own = s.owner == b.actor
	banned, targets, err := t.ban(b)
	if err != nil {
		return result{}, err
	}
	out := ok
	changed := false
	if b.category == "" && (b.kind == 10 || b.kind == 11) {
		out = result{400, ""}
	} else {
		var count int
		var reason string
		err = t.row(`SELECT COUNT(*) OVER(),COALESCE(reason,'') FROM warnings WHERE "userID"=$1 AND "issueTime">$2 AND enabled=1 AND type=0 LIMIT 1`, b.actor, time.Now().UnixMilli()-int64(number(h.cfg, "hoursAfterWarningExpires", 16300000)*3600000)).Scan(&count, &reason)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return result{}, err
		}
		if float64(count) >= number(h.cfg, "maxNumberOfActiveWarnings", 1) {
			msg := "Vote rejected due to a tip from a moderator. This means that we noticed you were making some common mistakes that are not malicious, and we just want to clarify the rules. Could you please send a message in Matrix so we can further help you?"
			if reason != "" {
				msg += " Tip message: '" + reason + "'"
			}
			out = result{403, msg}
		} else if !banned {
			if b.category != "" {
				out, changed, err = t.categoryVote(b, s)
			} else {
				out, changed, err = t.scoreVote(b, s, details)
			}
			if err != nil {
				return result{}, err
			}
		}
	}
	if err = tx.Commit(); err != nil {
		return result{}, err
	}
	if changed {
		targets = append(targets, s)
	}
	for _, target := range targets {
		h.invalidate(context.WithoutCancel(ctx), target)
	}
	return out, nil
}
func (t voteTx) ban(b ballot) (bool, []segment, error) {
	var user, ip bool
	err := t.row(`SELECT EXISTS(SELECT 1 FROM "shadowBannedUsers" WHERE "userID"=$1), EXISTS(SELECT 1 FROM "shadowBannedIPs" WHERE "hashedIP"=$2)`, b.actor, b.ip).Scan(&user, &ip)
	if err != nil || user || !ip {
		return user || ip, nil, err
	}
	if err = t.exec(`INSERT INTO "shadowBannedUsers" ("userID") SELECT $1 WHERE NOT EXISTS(SELECT 1 FROM "shadowBannedUsers" WHERE "userID"=$1) ON CONFLICT DO NOTHING`, b.actor); err != nil {
		return false, nil, err
	}
	for _, category := range t.categories() {
		if err = t.exec(`UPDATE "sponsorTimes" SET "shadowHidden"=1 WHERE "userID"=$1 AND category=$2 AND NOT EXISTS(SELECT 1 FROM "lockCategories" l WHERE l."videoID"="sponsorTimes"."videoID" AND l.service="sponsorTimes".service AND l.category="sponsorTimes".category)`, b.actor, category); err != nil {
			return false, nil, err
		}
	}
	rows, err := t.QueryContext(t.ctx, `SELECT DISTINCT "videoID",service,COALESCE("hashedVideoID",'') FROM "sponsorTimes" WHERE "userID"=$1`, b.actor)
	if err != nil {
		return false, nil, err
	}
	defer rows.Close()
	var targets []segment
	for rows.Next() {
		s := segment{owner: b.actor}
		if err = rows.Scan(&s.video, &s.service, &s.digest); err != nil {
			return false, nil, err
		}
		targets = append(targets, s)
	}
	return true, targets, rows.Err()
}
func (t voteTx) scoreVote(b ballot, s segment, d videoDetails) (result, bool, error) {
	if !b.vip && !b.temp && !b.own && s.score <= -2 && s.action != "full" {
		switch b.kind {
		case 1:
			return result{403, "Not allowed to upvote segment with too many downvotes unless you are VIP."}, false, nil
		case 0:
			return ok, false, nil
		}
	}
	delta := 0
	switch b.kind {
	case 1:
		delta = 1
	case 0:
		delta = -1
	case 20:
	default:
		return result{400, ""}, false, nil
	}
	var prior int
	var oldUser string
	err := t.row(`SELECT type,"userID" FROM `+t.private+`votes WHERE "UUID"=$1 AND ("userID"=$2 OR "normalUserID"=$3) ORDER BY CASE WHEN "userID"=$2 THEN 0 ELSE 1 END LIMIT 1`, b.id, b.anonymous, b.actor).Scan(&prior, &oldUser)
	exists := err == nil
	if !exists && !errors.Is(err, sql.ErrNoRows) {
		return result{}, false, err
	}
	previous := 0
	if exists {
		b.anonymous = oldUser
		switch {
		case prior == 1:
			previous = 1
		case prior == 0:
			previous = -1
		case prior < 0:
			previous = prior
		}
	}
	stored := b.kind
	if delta < 0 && (b.vip || b.temp || b.own) {
		next := -(s.score + 2 - previous)
		if next != delta {
			stored = next
		}
		delta = next
	}
	allowed := b.vip || b.temp
	if !allowed && !(b.own && delta > 0 && previous >= 0) {
		blocked := false
		if b.kind != 1 || s.score <= -2 {
			blocked = s.locked != 0
			if !blocked {
				blocked, err = t.exists(`SELECT 1 FROM "lockCategories" WHERE "videoID"=$1 AND service=$2 AND category=$3 AND "actionType"=$4`, s.video, s.service, s.category, s.action)
				if err != nil {
					return result{}, false, err
				}
			}
		}
		if !blocked {
			err = t.row(`SELECT EXISTS(SELECT 1 FROM "sponsorTimes" WHERE "userID"=$1 AND category=$2 AND votes>-2 AND hidden=0 AND "shadowHidden"=0) AND NOT EXISTS(SELECT 1 FROM `+t.private+`votes WHERE "UUID"=$3 AND "hashedIP"=$4 AND "userID"!=$5)`, b.actor, s.category, b.id, b.ip, b.anonymous).Scan(&allowed)
			if err != nil {
				return result{}, false, err
			}
		}
	}
	if allowed {
		if exists {
			err = t.exec(`UPDATE `+t.private+`votes SET type=$1,"originalType"=$2 WHERE "userID"=$3 AND "UUID"=$4`, stored, b.kind, b.anonymous, b.id)
		} else {
			err = t.exec(`INSERT INTO `+t.private+`votes ("UUID","userID","hashedIP",type,"normalUserID","originalType") VALUES ($1,$2,$3,$4,$5,$6)`, b.id, b.anonymous, b.ip, stored, b.actor, b.kind)
		}
		if err != nil {
			return result{}, false, err
		}
		q := `UPDATE "sponsorTimes" SET votes=votes+$1`
		args := []any{delta - previous}
		if b.vip {
			if delta > 0 {
				q += `,locked=1,hidden=0,"shadowHidden"=0`
				duration := d.duration(s.cid)
				if duration > 0 && math.Abs(s.duration-duration) > 2 {
					q += `,"videoDuration"=$2`
					args = append(args, duration)
				}
			} else {
				q += `,locked=0`
			}
		} else if b.temp && delta > 0 {
			q += `,hidden=0`
		}
		q += fmt.Sprintf(` WHERE "UUID"=$%d`, len(args)+1)
		if err = t.exec(q, append(args, b.id)...); err != nil {
			return result{}, false, err
		}
	}
	if b.kind == 0 {
		hidden, err := t.hideStale(s, d)
		return ok, allowed || hidden, err
	}
	return ok, allowed, nil
}
