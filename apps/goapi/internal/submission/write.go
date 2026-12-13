package submission

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sort"
	"time"

	"bsb/goapi/internal/cache"
	"bsb/goapi/internal/identity"
)

func (h *handler) write(t transaction, in *input, d details, official float64, tempVIP bool, ip string, targets map[cache.SegmentTarget]bool) ([]object, error) {
	now := time.Now().UnixMilli()
	var count int
	var reason string
	err := t.row(`SELECT COUNT(*) OVER(),COALESCE(reason,'') FROM warnings WHERE "userID"=? AND "issueTime">? AND enabled=1 AND type=0 ORDER BY length(COALESCE(reason,'')) DESC,"issueTime" DESC LIMIT 1`, in.actor, now-int64(number(h.cfg, "hoursAfterWarningExpires", 16300000)*3600000)).Scan(&count, &reason)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	if float64(count) >= number(h.cfg, "maxNumberOfActiveWarnings", 1) {
		msg := "Submission rejected due to a tip from a moderator. This means that we noticed you were making some common mistakes that are not malicious, and we just want to clarify the rules. Could you please send a message in matrix.to/#/#sponsor:ajay.app so we can further help you? Your userID is " + in.actor + "."
		if reason != "" {
			msg += "\n\nTip message: '" + reason + "'"
		}
		return nil, problem{403, msg}
	}
	var vip bool
	if err = t.row(`SELECT EXISTS(SELECT 1 FROM "vipUsers" WHERE "userID"=?)`, in.actor).Scan(&vip); err != nil {
		return nil, err
	}
	var fresh []segment
	duplicates := map[string]segment{}
	for _, s := range in.segments {
		if !vip {
			var reason string
			err = t.row(`SELECT COALESCE(reason,'') FROM "lockCategories" WHERE "videoID"=? AND service='YouTube' AND cid IN ('',?) AND category=? AND "actionType"=? LIMIT 1`, in.video, in.cid, s.category, s.action).Scan(&reason)
			if err == nil {
				targets[in.cacheTarget(in.actor)] = true
				msg := fmt.Sprintf("当前分 P 的 %s 分类已锁定，无法提交 %s 类型的标记。", s.category, s.action)
				if reason != "" {
					msg += "\n锁定原因：" + reason
				}
				return nil, problem{403, msg}
			}
			if !errors.Is(err, sql.ErrNoRows) {
				return nil, err
			}
		}
		if err = h.rules(s, in.duration, vip || tempVIP); err != nil {
			return nil, err
		}
		var id string
		err = t.row(`SELECT "UUID" FROM "sponsorTimes" WHERE "videoID"=? AND cid=? AND service='YouTube' AND "startTime"=? AND "endTime"=? AND category=? AND "actionType"=? AND description='' LIMIT 1`, in.video, in.cid, s.start, s.end, s.category, s.action).Scan(&id)
		switch {
		case errors.Is(err, sql.ErrNoRows):
			fresh = append(fresh, s)
		case err != nil:
			return nil, err
		case s.action == "full":
			duplicates[id] = s
		}
	}
	if len(fresh) == 0 && len(duplicates) == 0 {
		return nil, problem{409, "该片段已经被提交！"}
	}
	if !vip && !tempVIP {
		duration := official
		if duration == 0 {
			duration = in.duration
		}
		if err = h.coverage(t, in, duration); err != nil {
			return nil, err
		}
	}
	banned, err := h.checkBan(t, in.actor, ip, targets)
	if err != nil {
		return nil, err
	}
	if !banned {
		for id, s := range duplicates {
			owner, e := t.upvote(in, s, id, ip, vip, tempVIP, official)
			if e != nil {
				return nil, e
			}
			if owner != "" {
				targets[in.cacheTarget(owner)] = true
			}
		}
	}
	rep, err := t.reputation(in.actor)
	if err != nil {
		return nil, err
	}
	for _, p := range d.Pages {
		if err = t.exec(`INSERT INTO "videoInfo" ("videoID",cid,"channelID",title,part,"partTitile",published) VALUES (?,?,?,?,?,?,?) ON CONFLICT ("videoID",cid) DO NOTHING`, in.video, string(p.CID), string(*d.Owner.Mid), d.Title, p.Page, p.Part, d.Pubdate); err != nil {
			return nil, err
		}
	}
	// Readers join private ownership by video, page, service and timestamp. Reserve a distinct timestamp for each submission batch.
	var latest int64
	if err = t.row(`SELECT COALESCE(MAX("timeSubmitted"),0) FROM `+t.private+`."sponsorTimes" WHERE "videoID"=? AND (cid=? OR cid IS NULL OR cid='') AND service='YouTube'`, in.video, in.cid).Scan(&latest); err != nil {
		return nil, err
	}
	if latest >= now {
		if latest == math.MaxInt64 {
			return nil, errors.New("submission timestamp overflow")
		}
		now = latest + 1
	}
	out := []object{}
	hidden := 0
	if banned {
		hidden = 1
	}
	for _, s := range fresh {
		if banned && s.action == "full" {
			continue
		}
		id := submissionID(in, s)
		if err = t.exec(`INSERT INTO "sponsorTimes" ("videoID",cid,"startTime","endTime",votes,locked,"UUID","userID","timeSubmitted",views,category,"actionType",service,"videoDuration",reputation,"shadowHidden","hashedVideoID","userAgent",description) VALUES(?,?,?,?,0,0,?,?,?,0,?,?,'YouTube',?,?,?,?,?,'')`, in.video, in.cid, s.start, s.end, id, in.actor, now, s.category, s.action, in.duration, rep, hidden, identity.Hash(in.video, 1), in.agent); err != nil {
			return nil, err
		}
		if err = t.exec(`INSERT INTO `+t.private+`."sponsorTimes" ("videoID",cid,"hashedIP","timeSubmitted",service) VALUES(?,?,?,?,'YouTube')`, in.video, in.cid, ip, now); err != nil {
			return nil, err
		}
		out = append(out, object{"UUID": id, "category": s.category, "segment": s.raw})
		targets[in.cacheTarget(in.actor)] = true
	}
	return out, nil
}

func submissionID(in *input, s segment) string {
	var b bytes.Buffer
	encoder := json.NewEncoder(&b)
	encoder.SetEscapeHTML(false)
	start, end := s.start, s.end
	if start == 0 {
		start = 0
	}
	if end == 0 {
		end = 0
	}
	_ = encoder.Encode([]any{in.video, in.cid, start, end, in.actor, "", s.category, s.action, "YouTube"})
	return identity.Hash(string(bytes.TrimSuffix(b.Bytes(), []byte("\n"))), 1) + "7"
}

func (h *handler) coverage(t transaction, in *input, duration float64) error {
	if duration == 0 {
		return nil
	}
	ranges := [][2]float64{}
	for _, s := range in.segments {
		if !h.categories[s.category].ExcludeFromCoverage {
			ranges = append(ranges, [2]float64{s.start, s.end})
		}
	}
	rows, err := t.rows(`SELECT "startTime","endTime" FROM "sponsorTimes" WHERE "userID"=? AND "videoID"=? AND cid=? AND service='YouTube' AND votes>-1 AND category!='padding' AND hidden=0`, in.actor, in.video, in.cid)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var r [2]float64
		if err = rows.Scan(&r[0], &r[1]); err != nil {
			return err
		}
		ranges = append(ranges, r)
	}
	if err = rows.Err(); err != nil {
		return err
	}
	sort.Slice(ranges, func(i, j int) bool { return ranges[i][0] < ranges[j][0] })
	var total, end float64
	for _, r := range ranges {
		total += max(0, r[1]-max(r[0], end))
		end = max(end, r[1])
	}
	if total > duration*.8 {
		return problem{403, "Submissions rejected: 您提交的片段总长度超过了视频的80%。 If this is an issue, contact a moderator."}
	}
	return nil
}

func (h *handler) checkBan(t transaction, user, ip string, targets map[cache.SegmentTarget]bool) (bool, error) {
	var userBan, ipBan bool
	err := t.row(`SELECT EXISTS(SELECT 1 FROM "shadowBannedUsers" WHERE "userID"=?),EXISTS(SELECT 1 FROM "shadowBannedIPs" WHERE "hashedIP"=?)`, user, ip).Scan(&userBan, &ipBan)
	if err != nil || userBan || !ipBan {
		return userBan || ipBan, err
	}
	if err = t.exec(`INSERT INTO "shadowBannedUsers" ("userID") VALUES (?) ON CONFLICT DO NOTHING`, user); err != nil {
		return false, err
	}
	for name, cat := range h.categories {
		if !cat.Enabled {
			continue
		}
		rows, e := t.rows(`UPDATE "sponsorTimes" SET "shadowHidden"=1 WHERE "userID"=? AND category=? AND NOT EXISTS(SELECT 1 FROM "lockCategories" l WHERE l."videoID"="sponsorTimes"."videoID" AND l.service="sponsorTimes".service AND l.category="sponsorTimes".category) RETURNING "videoID"`, user, name)
		if e != nil {
			return false, e
		}
		for rows.Next() {
			var video string
			if e = rows.Scan(&video); e != nil {
				rows.Close()
				return false, e
			}
			targets[cache.SegmentTarget{VideoID: video, ReputationUserID: user}] = true
		}
		e = rows.Err()
		rows.Close()
		if e != nil {
			return false, e
		}
	}
	return true, nil
}

func (t transaction) upvote(in *input, s segment, id, ip string, vip, temp bool, duration float64) (string, error) {
	anon := identity.Hash(in.user+id, 5000)
	if in.signed {
		anon = identity.Hash("bsb-signed-vote:"+in.actor+":"+id, 5000)
	}
	var owner string
	var score, locked int
	var oldDuration float64
	err := t.row(`SELECT "userID",votes,locked,COALESCE("videoDuration",0) FROM "sponsorTimes" WHERE "UUID"=?`, id).Scan(&owner, &score, &locked, &oldDuration)
	if err != nil {
		return "", err
	}
	var prev int
	var stored string
	err = t.row(`SELECT type,"userID" FROM `+t.private+`.votes WHERE "UUID"=? AND ("userID"=? OR "normalUserID"=?) ORDER BY CASE WHEN "userID"=? THEN 0 ELSE 1 END LIMIT 1`, id, anon, in.actor, anon).Scan(&prev, &stored)
	exists := err == nil
	if !exists && !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}
	previous := 0
	if exists {
		anon = stored
		switch {
		case prev == 0:
			previous = -1
		case prev == 1 || prev < 0:
			previous = prev
		}
	}
	if !vip && !temp {
		if owner == in.actor && previous >= 0 {
			return "", nil
		}
		if score <= -2 {
			var blocked bool
			if err = t.row(`SELECT EXISTS(SELECT 1 FROM "lockCategories" WHERE "videoID"=? AND service='YouTube' AND category=? AND "actionType"='full')`, in.video, s.category).Scan(&blocked); err != nil || locked != 0 || blocked {
				return "", err
			}
		}
		var eligible bool
		err = t.row(`SELECT EXISTS(SELECT 1 FROM "sponsorTimes" WHERE "userID"=? AND category=? AND votes>-2 AND hidden=0 AND "shadowHidden"=0) AND NOT EXISTS(SELECT 1 FROM `+t.private+`.votes WHERE "UUID"=? AND "hashedIP"=? AND "userID"!=?)`, in.actor, s.category, id, ip, anon).Scan(&eligible)
		if err != nil || !eligible {
			return "", err
		}
	}
	if exists {
		err = t.exec(`UPDATE `+t.private+`.votes SET type=1,"originalType"=1 WHERE "userID"=? AND "UUID"=?`, anon, id)
	} else {
		err = t.exec(`INSERT INTO `+t.private+`.votes ("UUID","userID","hashedIP",type,"normalUserID","originalType") VALUES(?,?,?,1,?,1)`, id, anon, ip, in.actor)
	}
	if err != nil {
		return "", err
	}
	if err = t.exec(`UPDATE "sponsorTimes" SET votes=votes+? WHERE "UUID"=?`, 1-previous, id); err != nil {
		return "", err
	}
	if vip {
		err = t.exec(`UPDATE "sponsorTimes" SET locked=1,hidden=0,"shadowHidden"=0 WHERE "UUID"=?`, id)
		if err == nil && duration > 0 && math.Abs(oldDuration-duration) > 2 {
			err = t.exec(`UPDATE "sponsorTimes" SET "videoDuration"=? WHERE "UUID"=?`, duration, id)
		}
	} else if temp {
		err = t.exec(`UPDATE "sponsorTimes" SET hidden=0 WHERE "UUID"=?`, id)
	}
	return owner, err
}
