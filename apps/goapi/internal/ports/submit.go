package ports

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

var biliURL = regexp.MustCompile(`video/(BV[0-9A-Za-z]{10})(?:$|/)`)
var ytURL = regexp.MustCompile(`(?:v=|/|youtu.be/)([0-9A-Za-z_-]{11})(?:/|[?&]t=\d+s?)?>?(?:\s|$)`)
var ytNegative = regexp.MustCompile(`/(?:channel|c)/.+|/@.+|[a-f0-9]{64,65}|youtube\.com/clip/`)
var ytLoose = regexp.MustCompile(`[0-9A-Za-z_-]{11}`)
var floatPrefix = regexp.MustCompile(`^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?`)

func sanitize(b, y string) (string, string, error) {
	b, err := url.PathUnescape(b)
	if err != nil {
		return "", "", err
	}
	y, err = url.PathUnescape(y)
	if err != nil {
		return "", "", err
	}
	if !bv.MatchString(b) {
		m := biliURL.FindStringSubmatch(b)
		b = ""
		if len(m) > 1 {
			b = m[1]
		}
	}
	if !youtubeID.MatchString(y) {
		switch {
		case ytNegative.MatchString(y):
			y = ""
		case ytURL.MatchString(y):
			y = ytURL.FindStringSubmatch(y)[1]
		default:
			y = ytLoose.FindString(y)
		}
	}
	return b, y, nil
}

const biliFailure = "无法获取B站视频信息，请重试。\n如果始终无法提交，您可以前往项目地址反馈：https://github.com/Sunwuyuan/BilibiliSponsorBlockNext/issues/new"

type record struct {
	binding
	hidden                   int
	biliDuration, ytDuration float64
	agent                    string
}

func (s service) submit(r *http.Request, p params) (result, error) {
	if p == nil {
		p = params{}
	}
	for k, v := range r.URL.Query() {
		if len(v) != 1 {
			p[k] = v
		} else if v[0] != "" || k == "cid" || k == "userAgent" {
			p[k] = v[0]
		}
	}
	ctx := r.Context()
	cid := cidValue(p["cid"])
	if _, has := p["cid"]; has && cid == "" {
		return result{400, "cid有误"}, nil
	}
	raw := accountInput(r, p["userID"])
	if raw == "" && (p["userID"] == nil || p["userID"] == "") {
		return result{400, "No userID provided"}, nil
	}
	b, y := text(p["bvID"]), text(p["ytbID"])
	if s.cfg["mode"] != "test" {
		var err error
		b, y, err = sanitize(b, y)
		if err != nil {
			return result{400, "视频链接格式有误"}, nil
		}
	}
	bad := []string{}
	msg := ""
	if y == "" {
		bad = append(bad, "ytbID")
	}
	if b == "" {
		bad = append(bad, "bvID")
	}
	if raw == "" || s.short(raw) {
		bad = append(bad, "userID")
		if raw != "" {
			n := s.cfg["minUserIDLength"]
			if n == nil {
				n = 30
			}
			msg = fmt.Sprintf("userID must be at least %v characters long", n)
		}
	}
	if len(bad) > 0 {
		return result{400, "No valid " + strings.Join(bad, ", ") + ". " + msg}, nil
	}
	user := publicUser(r, raw)
	unlock, ok := s.cache.lock(ctx, "postPortVideo:"+b+"."+user, 20*time.Second)
	if !ok {
		return result{429, "已有正在进行的提交！"}, nil
	}
	defer unlock()
	d, items, err := s.sources(ctx, b, y)
	if d == nil {
		return result{400, biliFailure}, nil
	}
	if err != nil {
		return result{502, "无法获取搬运片段，请稍后重试。"}, nil
	}
	if cid == "" {
		if len(d.Pages) != 1 {
			return result{400, "插件暂时不支持绑定分P视频！"}, nil
		}
		cid = d.Pages[0].CID.String()
	}
	ytDur := s.sourceDuration(ctx, y, items)
	if ytDur == 0 {
		return result{502, "无法读取该 YouTube 视频的公开时长。请确认链接指向可公开播放的视频，稍后重试。"}, nil
	}
	bd, ok := d.pageDuration(cid)
	if !ok {
		return result{400, "cid有误！请刷新页面再试"}, nil
	}
	submitted := number(floatPrefix.FindString(strings.TrimSpace(fmt.Sprint(p["biliDuration"]))))
	if submitted == 0 || bd == 0 {
		return result{400, biliFailure}, nil
	}
	if !equal(submitted, bd) {
		return result{400, "视频时长异常，请刷新页面重试"}, nil
	}
	if !equal(submitted, bd, ytDur) {
		return result{400, "与YouTube视频时长不一致，无法绑定"}, nil
	}
	agent := text(p["userAgent"])
	if p["userAgent"] == nil {
		agent = r.Header.Get("Origin")
		if agent != "" {
			parts := strings.Split(agent, "://")
			agent = parts[len(parts)-1]
			if v := r.Header.Get("X-Ext-Version"); v != "" {
				agent += "/" + v
			}
		}
	}
	rec := record{binding: binding{BV: b, CID: cid, YT: y}, biliDuration: submitted, ytDuration: ytDur, agent: agent}
	ip := s.ip(r)
	dirty := false
	newBinding := false
	out, err := s.transaction(ctx, b, func(tx *sql.Tx) (result, error) {
		matches, err := existing(ctx, tx, b, cid)
		if err != nil {
			return result{}, err
		}
		var exact *record
		active := []record{}
		for i := range matches {
			m := &matches[i]
			if m.YT == y && equal(m.biliDuration, m.ytDuration, bd, ytDur) {
				if m.hidden != 0 {
					return result{409, "此YouTube视频已被标记为错误的搬运视频！"}, nil
				}
				if exact == nil {
					exact = m
				}
			}
			if m.hidden == 0 && m.Votes > -2 {
				active = append(active, *m)
			}
		}
		if exact != nil {
			_, err := s.applyVote(ctx, tx, exact.UUID, b, user, ip, 1, false, &dirty)
			return result{200, exact.binding}, err
		}
		hasActive := false
		for i, m := range active {
			if i == 0 && equal(m.biliDuration, bd) {
				duration := s.duration(ctx, m.YT)
				if duration == 0 {
					return result{502, "暂时无法核对已有绑定的视频时长，请稍后重试。"}, nil
				}
				if equal(duration, m.ytDuration, m.biliDuration) {
					hasActive = true
					continue
				}
			}
			for _, query := range []string{`UPDATE "portVideo" SET hidden=1 WHERE "UUID"=$1`, `UPDATE "sponsorTimes" SET hidden=1 WHERE "portUUID"=$1`} {
				if _, err := tx.ExecContext(ctx, query, m.UUID); err != nil {
					return result{}, err
				}
			}
			dirty = true
		}
		if hasActive {
			return result{409, "已有搬运视频绑定，请先投票，或在QQ群反馈"}, nil
		}
		now := time.Now().UnixMilli()
		rec.UUID = uuid("8", 1, b, cid, y, user, submitted, ytDur, now)
		rec.Locked, err = vip(ctx, tx, user)
		if err != nil {
			return result{}, err
		}
		_, err = tx.ExecContext(ctx, `INSERT INTO "portVideo" ("bvID",cid,"ytbID","UUID",votes,locked,"userID","timeSubmitted","biliDuration","ytbDuration","userAgent",hidden,"hashedBvID") VALUES ($1,$2,$3,$4,0,$5,$6,$7,$8,$9,$10,0,$11)`, b, cid, y, rec.UUID, rec.Locked, user, now, submitted, ytDur, agent, hash(b, 1))
		if err != nil {
			return result{}, err
		}
		_, err = tx.ExecContext(ctx, `INSERT INTO `+s.private+`"portVideo" ("bvID",cid,"UUID","hashedIP","timeSubmitted") VALUES ($1,$2,$3,$4,$5)`, b, cid, rec.UUID, ip, now)
		if err != nil {
			return result{}, err
		}
		if len(items) > 0 {
			for _, page := range d.Pages {
				_, err = tx.ExecContext(ctx, `INSERT INTO "videoInfo" ("videoID",cid,"channelID",title,part,"partTitile",published) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT ("videoID",cid) DO NOTHING`, b, page.CID.String(), d.Owner.Mid.String(), d.Title, page.Page, page.Part, d.Pubdate)
				if err != nil {
					return result{}, err
				}
			}
			rep, err := reputation(ctx, tx, user)
			if err != nil {
				return result{}, err
			}
			for _, item := range items {
				if err = s.saveSegment(ctx, tx, rec, item, now, ip, rep, 0, rec.Locked, submitted); err != nil {
					return result{}, err
				}
			}
		}
		newBinding = true
		dirty = dirty || len(items) > 0
		return result{200, params{"bvID": b, "cid": cid, "ytbID": y, "UUID": rec.UUID, "votes": 0, "locked": rec.Locked != 0}}, nil
	})
	if err == nil && (dirty || newBinding) {
		s.cache.invalidate(ctx, b, true, dirty)
	}
	return out, err
}
func existing(ctx context.Context, tx *sql.Tx, b, cid string) ([]record, error) {
	rows, err := tx.QueryContext(ctx, `SELECT `+columns+`,hidden,"biliDuration","ytbDuration" FROM "portVideo" WHERE "bvID"=$1 AND cid=$2 ORDER BY "timeSubmitted" DESC`, b, cid)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var matches []record
	for rows.Next() {
		var m record
		if err = m.scan(rows, &m.hidden, &m.biliDuration, &m.ytDuration); err != nil {
			return nil, err
		}
		matches = append(matches, m)
	}
	return matches, rows.Err()
}
func (s service) saveSegment(ctx context.Context, tx *sql.Tx, m record, item segment, now int64, ip string, rep float64, votes, locked int, duration float64) error {
	if len(item.Segment) < 2 {
		return errors.New("invalid SponsorBlock segment range")
	}
	id := uuid("9", 5000, m.BV, m.CID, m.YT, item.UUID, now)
	_, err := tx.ExecContext(ctx, `INSERT INTO "sponsorTimes" ("videoID",cid,"startTime","endTime",votes,locked,"UUID","userID","timeSubmitted",views,category,"actionType",service,"videoDuration",reputation,"shadowHidden","hashedVideoID","userAgent",description,"ytbID","ytbSegmentUUID","portUUID") VALUES ($1,$2,$3,$4,$5,$6,$7,'PORT',$8,0,$9,$10,'YouTube',$11,$12,0,$13,$14,$15,$16,$17,$18)`, m.BV, m.CID, item.Segment[0], item.Segment[1], votes, locked, id, now, item.Category, item.ActionType, duration, rep, hash(m.BV, 1), m.agent, item.Description, m.YT, item.UUID, m.UUID)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO `+s.private+`"sponsorTimes" ("videoID",cid,"hashedIP","timeSubmitted",service) VALUES ($1,$2,$3,$4,'YouTube')`, m.BV, m.CID, ip, now)
	return err
}
