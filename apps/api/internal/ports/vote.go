package ports

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	shared "bsb/goapi/internal/cache"
	"bsb/goapi/internal/federation"
)

var intPrefix = regexp.MustCompile(`^\d+`)
var hexPrefix = regexp.MustCompile(`^[0-9a-fA-F]+`)

// Vote types use JavaScript parseInt, including hexadecimal and a trailing suffix.
func voteType(value any) (int, error) {
	v := text(value)
	if n, ok := value.(float64); ok {
		v = jsonString(n)
	}
	v = strings.TrimSpace(v)
	negative := strings.HasPrefix(v, "-")
	if negative || strings.HasPrefix(v, "+") {
		v = v[1:]
	}
	base := 10
	digits := intPrefix.FindString(v)
	if strings.HasPrefix(v, "0x") || strings.HasPrefix(v, "0X") {
		base = 16
		digits = hexPrefix.FindString(v[2:])
	}
	n, err := strconv.ParseInt(digits, base, 32)
	if negative {
		n = -n
	}
	return int(n), err
}

func (s service) vote(r *http.Request, p params) (result, error) {
	id, bvid := text(p["UUID"]), text(p["bvID"])
	raw := accountInput(r, p["userID"])
	if _, ok := p["type"]; !ok || id == "" || bvid == "" || raw == "" {
		return result{400, "缺少参数"}, nil
	}
	if !bv.MatchString(bvid) {
		return result{400, "视频BV号有误"}, nil
	}
	if s.short(raw) {
		return result{400, "用户ID有误"}, nil
	}
	unlock, ok := s.cache.lock(r.Context(), "voteOnPortVideo:"+id+"."+raw, 20*time.Second)
	if !ok {
		return result{429, "正在投票中……"}, nil
	}
	defer unlock()
	kind, err := voteType(p["type"])
	if err != nil || kind != 0 && kind != 1 && kind != 20 {
		return result{400, "不支持的类型"}, nil
	}
	ctx := r.Context()
	user := publicUser(r, raw)
	temp := s.tempVIP(ctx, user, bvid)
	dirty := false
	ip := s.ip(r)
	out, err := s.transaction(ctx, bvid, func(tx *sql.Tx) (result, error) { return s.applyVote(ctx, tx, id, bvid, user, ip, kind, temp, &dirty) })
	if err == nil && dirty {
		s.cache.invalidate(ctx, bvid, true, true)
	}
	return out, err
}
func (s service) tempVIP(ctx context.Context, user, bvid string) bool {
	channel, err := shared.FromContext(ctx).Get(ctx, "vip.temp."+user)
	if err != nil || len(channel) == 0 {
		return false
	}
	if raw, err := shared.FromContext(ctx).Get(ctx, "video.detail.v2.videoID."+bvid); err == nil {
		var cached struct{ AuthorID string }
		if json.Unmarshal(raw, &cached) == nil && cached.AuthorID != "" {
			return cached.AuthorID == string(channel)
		}
	}
	d := s.bili(ctx, bvid)
	return d != nil && d.Owner.Mid.String() == string(channel)
}
func vip(ctx context.Context, tx *sql.Tx, user string) (int, error) {
	var n int
	err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM "vipUsers" WHERE "userID"=$1`, user).Scan(&n)
	return min(n, 1), err
}
func (s service) applyVote(ctx context.Context, tx *sql.Tx, id, bvid, user, ip string, kind int, temp bool, dirty *bool) (result, error) {
	var video, owner string
	var old int
	err := tx.QueryRowContext(ctx, `SELECT "bvID","userID",votes FROM "portVideo" WHERE "UUID"=$1`, id).Scan(&video, &owner, &old)
	if errors.Is(err, sql.ErrNoRows) {
		if remote, fErr := federation.PortByUUID(ctx, s.mux, id); fErr == nil && remote != nil && remote.Video == bvid {
			sub := remote.SubmittedAt
			if sub <= 0 {
				sub = time.Now().UnixMilli()
			}
			_, _ = tx.ExecContext(ctx, `INSERT INTO "portVideo" ("bvID","ytbID","biliDuration","ytbDuration","UUID",hidden,votes,locked,"userID","timeSubmitted","hashedBvID","userAgent",cid) VALUES ($1,$2,0,0,$3,0,$4,0,$5,$6,$7,'',$8) ON CONFLICT ("UUID") DO NOTHING`,
				remote.Video, remote.Youtube, remote.UUID, remote.Votes, remote.User, sub, remote.VideoHash, remote.CID)
			err = tx.QueryRowContext(ctx, `SELECT "bvID","userID",votes FROM "portVideo" WHERE "UUID"=$1`, id).Scan(&video, &owner, &old)
		}
	}
	if errors.Is(err, sql.ErrNoRows) {
		return result{404, nil}, nil
	}
	if err != nil {
		return result{}, err
	}
	if video != bvid {
		return result{400, "视频信息不匹配！"}, nil
	}
	isVIP, err := vip(ctx, tx, user)
	if err != nil {
		return result{}, err
	}
	table := s.private + `"portVideoVotes"`
	var previous, original int
	err = tx.QueryRowContext(ctx, `SELECT type,"originalVotes" FROM `+table+` WHERE "UUID"=$1 AND "userID"=$2`, id, user).Scan(&previous, &original)
	if errors.Is(err, sql.ErrNoRows) {
		previous = -1
	} else if err != nil {
		return result{}, err
	}
	next := old
	ok := result{200, nil}
	if previous == kind {
		return ok, nil
	}
	switch kind {
	case 1:
		next++
		if previous == 0 {
			next++
		}
	case 0:
		if owner == user || isVIP != 0 || temp {
			next = -2
			kind = 2
		} else {
			next--
			if previous == 1 {
				next--
			}
		}
	case 20:
		switch previous {
		case 0:
			next++
		case 1:
			next--
		case 2:
			next = original
		}
	}
	if next == old {
		return ok, nil
	}
	now := time.Now().UnixMilli()
	if previous < 0 {
		_, err = tx.ExecContext(ctx, `INSERT INTO `+table+` ("bvID","UUID",type,"originalVotes","userID","hashedIP","timeSubmitted") VALUES ($1,$2,$3,$4,$5,$6,$7)`, bvid, id, kind, old, user, ip, now)
	} else {
		_, err = tx.ExecContext(ctx, `UPDATE `+table+` SET type=$1,"originalVotes"=$2,"originalType"=$3,"hashedIP"=$4,"timeSubmitted"=$5 WHERE "UUID"=$6 AND "userID"=$7`, kind, old, previous, ip, now, id, user)
	}
	if err != nil {
		return result{}, err
	}
	if _, err = tx.ExecContext(ctx, `UPDATE "portVideo" SET votes=$1 WHERE "UUID"=$2`, next, id); err != nil {
		return result{}, err
	}
	if next <= -2 {
		_, err = tx.ExecContext(ctx, `UPDATE "sponsorTimes" SET hidden=2 WHERE "portUUID"=$1`, id)
		*dirty = true
	} else if old <= -2 {
		_, err = tx.ExecContext(ctx, `UPDATE "sponsorTimes" SET hidden=0 WHERE "portUUID"=$1 AND hidden=2`, id)
		*dirty = true
	}
	return ok, err
}
