package federation

import (
	"context"
	"database/sql"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"bsb/goapi/internal/storage"
)

type cachedPeerRanking struct {
	peerHeight  int64
	localHeight int64
	expires     time.Time
	leaders     []peerLeader
}

type peerLeader struct {
	userID      string
	name        string
	submissions int64
	minutes     float64
	views       float64
}

type peerReportCache struct {
	sync.Mutex
	rankings map[string]cachedPeerRanking
}

var siteCategoryLabels = map[string]string{
	"sponsor":          "赞助/恰饭",
	"selfpromo":        "无偿/自我推广",
	"exclusive_access": "独家访问/抢先体验",
	"interaction":      "三连/互动提醒",
	"poi_highlight":    "精彩时刻/重点",
	"intro":            "过场/开场动画",
	"outro":            "鸣谢/结束画面",
	"preview":          "回顾/概要",
	"padding":          "填充内容/前黑/后黑",
	"filler":           "离题闲聊/玩笑",
	"music_offtopic":   "音乐:非音乐部分",
	"jumpscare":        "惊吓片段",
	"aigc_voiceover":   "AI 配音",
	"aigc_script":      "AI 文案",
	"aigc_video":       "AI 视频",
	"aigc_overall":     "AI 生成",
}

func formatSiteClock(sec float64) string {
	ms := int64(math.Round(math.Abs(sec) * 1000))
	sign := ""
	if sec < 0 {
		sign = "-"
	}
	return fmt.Sprintf("%s%02d:%02d.%03d", sign, ms/60000, ms/1000%60, ms%1000)
}

func formatSiteTime(ms int64) string {
	return time.UnixMilli(ms).In(time.FixedZone("UTC+8", 8*3600)).Format("2006-01-02 15:04:05")
}

func (s *service) existingLocalTableUUIDs(ctx context.Context, table string, ids []string) (map[string]bool, error) {
	present := map[string]bool{}
	if s.app == nil || len(ids) == 0 {
		return present, nil
	}
	unique := make([]string, 0, len(ids))
	seen := map[string]bool{}
	for _, id := range ids {
		if id != "" && !seen[id] {
			seen[id] = true
			unique = append(unique, id)
		}
	}
	if len(unique) == 0 {
		return present, nil
	}
	_, err := storage.ReadPublic(ctx, s.app, func(ctx context.Context, q storage.ReadQueries) (struct{}, error) {
		for start := 0; start < len(unique); start += 256 {
			batch := unique[start:min(len(unique), start+256)]
			args := make([]any, len(batch))
			marks := make([]string, len(batch))
			for i, id := range batch {
				args[i] = id
				marks[i] = fmt.Sprintf("$%d", i+1)
			}
			rs, err := q.QueryContext(ctx, `SELECT "UUID" FROM "`+table+`" WHERE "UUID" IN (`+strings.Join(marks, ",")+`)`, args...)
			if err != nil {
				return struct{}{}, err
			}
			for rs.Next() {
				var u string
				if err := rs.Scan(&u); err != nil {
					rs.Close()
					return struct{}{}, err
				}
				present[u] = true
			}
			if err := rs.Err(); err != nil {
				rs.Close()
				return struct{}{}, err
			}
			rs.Close()
		}
		return struct{}{}, nil
	})
	return present, err
}

func (s *service) localUserNames(ctx context.Context, ids []string) map[string]string {
	names := map[string]string{}
	if s.app == nil || len(ids) == 0 {
		return names
	}
	unique := make([]string, 0, len(ids))
	seen := map[string]bool{}
	for _, id := range ids {
		if id != "" && !seen[id] {
			seen[id] = true
			unique = append(unique, id)
		}
	}
	_, _ = storage.ReadPublic(ctx, s.app, func(ctx context.Context, q storage.ReadQueries) (struct{}, error) {
		for start := 0; start < len(unique); start += 256 {
			batch := unique[start:min(len(unique), start+256)]
			args := make([]any, len(batch))
			marks := make([]string, len(batch))
			for i, id := range batch {
				args[i] = id
				marks[i] = fmt.Sprintf("$%d", i+1)
			}
			rs, err := q.QueryContext(ctx, `SELECT "userID","userName" FROM "userNames" WHERE "userID" IN (`+strings.Join(marks, ",")+`)`, args...)
			if err != nil {
				return struct{}{}, err
			}
			for rs.Next() {
				var uid, uname string
				if rs.Scan(&uid, &uname) == nil && uname != "" {
					names[uid] = uname
				}
			}
			rs.Close()
		}
		return struct{}{}, nil
	})
	return names
}

func (s *service) peerDeltaLeaders(ctx context.Context, server string) ([]peerLeader, error) {
	db, err := s.readDB()
	if err != nil {
		return nil, err
	}
	var peerH, localH int64
	if e := attempt(func() {
		peerH = number(last(db, server)["seq"])
		localH = number(last(db, s.url)["seq"])
	}); e != nil {
		return nil, e
	}
	s.reportCache.Lock()
	if s.reportCache.rankings == nil {
		s.reportCache.rankings = map[string]cachedPeerRanking{}
	}
	if cached, ok := s.reportCache.rankings[server]; ok && cached.peerHeight == peerH && cached.localHeight == localH && time.Now().Before(cached.expires) {
		out := slices.Clone(cached.leaders)
		s.reportCache.Unlock()
		return out, nil
	}
	s.reportCache.Unlock()

	var leaders []peerLeader
	err = attempt(func() {
		tx := must(db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true}))
		defer tx.Rollback()
		idx := s.loadIdentityIndex(tx)
		// Fast SQLite exclusion against local origin's journal objects first.
		segRows := collect(must(tx.QueryContext(ctx, `SELECT r.uuid,r.user FROM fed_segments r
			WHERE r.origin=? AND r.active=1 AND r.votes>-2
			AND NOT EXISTS (SELECT 1 FROM objects l WHERE l.origin=? AND l.object='segment/'||r.uuid)`, server, s.url)))
		var candidateUUIDs []string
		for _, r := range segRows {
			candidateUUIDs = append(candidateUUIDs, text(r["uuid"]))
		}
		localPresent, dbErr := s.existingLocalTableUUIDs(ctx, "sponsorTimes", candidateUUIDs)
		if dbErr != nil {
			panic(dbErr)
		}
		counts := map[string]int64{}
		var users []string
		for _, r := range segRows {
			id := text(r["uuid"])
			if localPresent[id] {
				continue
			}
			rawUser := text(r["user"])
			canon := idx.canonical(rawUser)
			if idx.deniedSub[rawUser] || idx.deniedSub[canon] {
				continue
			}
			if _, ok := counts[canon]; !ok {
				users = append(users, canon)
			}
			counts[canon]++
		}
		portRows := collect(must(tx.QueryContext(ctx, `SELECT DISTINCT r.user FROM fed_ports r
			WHERE r.origin=? AND r.active=1 AND r.votes>-2
			AND NOT EXISTS (SELECT 1 FROM objects l WHERE l.origin=? AND l.object='port/'||r.uuid)`, server, s.url)))
		for _, r := range portRows {
			rawUser := text(r["user"])
			canon := idx.canonical(rawUser)
			if idx.deniedSub[rawUser] || idx.deniedSub[canon] {
				continue
			}
			if _, ok := counts[canon]; !ok {
				counts[canon] = 0
				users = append(users, canon)
			}
		}
		if len(users) == 0 {
			return
		}
		banned, banErr := s.shadowBannedSet(ctx, users)
		if banErr != nil {
			panic(banErr)
		}
		fedNames := map[string]string{}
		for start := 0; start < len(users); start += 256 {
			batch := users[start:min(len(users), start+256)]
			args := make([]any, len(batch))
			for i, u := range batch {
				args[i] = u
			}
			for _, r := range collect(must(tx.QueryContext(ctx, "SELECT user,name FROM fed_names WHERE user IN ("+marks(len(batch))+") AND name!='' ORDER BY updated_at DESC", args...))) {
				u := idx.canonical(text(r["user"]))
				if fedNames[u] == "" && !idx.deniedName[u] {
					fedNames[u] = text(r["name"])
				}
			}
		}
		localNames := s.localUserNames(ctx, users)
		for _, u := range users {
			if banned[u] {
				continue
			}
			display := localNames[u]
			if display == "" {
				display = fedNames[u]
			}
			if display == "" {
				display = u
			}
			leaders = append(leaders, peerLeader{userID: u, name: display, submissions: counts[u]})
		}
		sort.Slice(leaders, func(i, j int) bool {
			if leaders[i].submissions != leaders[j].submissions {
				return leaders[i].submissions > leaders[j].submissions
			}
			return leaders[i].userID < leaders[j].userID
		})
	})
	if err != nil {
		return nil, err
	}
	s.reportCache.Lock()
	s.reportCache.rankings[server] = cachedPeerRanking{
		peerHeight:  peerH,
		localHeight: localH,
		expires:     time.Now().Add(30 * time.Second),
		leaders:     slices.Clone(leaders),
	}
	s.reportCache.Unlock()
	return leaders, nil
}

func (s *service) servePeerRankingReport(ctx context.Context, w http.ResponseWriter, server string, u *url.URL) {
	leaders, err := s.peerDeltaLeaders(ctx, server)
	if err != nil {
		fail(w, 502, "report unavailable")
		return
	}
	escaped := strings.TrimSuffix(u.EscapedPath(), "/")
	q := u.Query()
	if escaped == "" {
		top := make([][]any, 0, min(5, len(leaders)))
		for _, l := range leaders[:min(5, len(leaders))] {
			top = append(top, []any{l.name, l.submissions, l.minutes, l.views})
		}
		reply(w, 200, obj{"kind": "home", "summary": obj{}, "leaders": top})
		return
	}
	accounts := q.Get("accounts") == "1"
	size := 25
	if accounts {
		size = 500
	}
	total := len(leaders)
	pages := max(1, (total+size-1)/size)
	reqPage, pErr := strconv.Atoi(strings.TrimSpace(q.Get("page")))
	if pErr != nil {
		reqPage = 1
	}
	if reqPage < 1 || reqPage > pages {
		reqPage = pages
	}
	off := (reqPage - 1) * size
	slice := leaders[off:min(off+size, total)]
	rowsOut := make([][]any, 0, len(slice))
	for _, l := range slice {
		item := []any{l.name, l.submissions, l.minutes, l.views}
		if accounts {
			item = append(item, l.userID)
		}
		rowsOut = append(rowsOut, item)
	}
	body := obj{"kind": "ranking", "leaders": rowsOut, "number": reqPage, "pages": pages}
	if !accounts {
		start := 0
		if total > 0 {
			start = off + 1
		}
		body["start"] = start
	}
	reply(w, 200, body)
}

func (s *service) deduplicatePeerReport(ctx context.Context, server string, doc obj) obj {
	if doc == nil {
		return nil
	}
	kind := text(doc["kind"])
	if kind == "" || kind == "missing" {
		return doc
	}
	db, err := s.readDB()
	var idx identityIndex
	if err == nil {
		_ = attempt(func() {
			tx := must(db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true}))
			defer tx.Rollback()
			idx = s.loadIdentityIndex(tx)
		})
	}

	var segUUIDs []string
	rawRecords, hasRecords := doc["records"].([]any)
	for _, item := range rawRecords {
		if m, ok := item.(obj); ok {
			segUUIDs = append(segUUIDs, text(m["uuid"]))
		}
	}
	localSegs, _ := s.existingLocalTableUUIDs(ctx, "sponsorTimes", segUUIDs)
	if hasRecords {
		filtered := make([]any, 0, len(rawRecords))
		for _, item := range rawRecords {
			m, ok := item.(obj)
			if !ok {
				continue
			}
			id := text(m["uuid"])
			if localSegs[id] {
				continue
			}
			if uid := text(m["userid"]); uid != "" && idx.toCanonical != nil {
				m["userid"] = idx.canonical(uid)
			}
			filtered = append(filtered, m)
		}
		doc["records"] = filtered
	}

	if rawBindings, ok := doc["youtube_bindings"].([]any); ok {
		var portUUIDs []string
		for _, item := range rawBindings {
			if m, ok := item.(obj); ok {
				portUUIDs = append(portUUIDs, text(m["uuid"]))
			}
		}
		localPorts, _ := s.existingLocalTableUUIDs(ctx, "portVideo", portUUIDs)
		filteredPorts := make([]any, 0, len(rawBindings))
		for _, item := range rawBindings {
			m, ok := item.(obj)
			if !ok || localPorts[text(m["uuid"])] {
				continue
			}
			filteredPorts = append(filteredPorts, m)
		}
		doc["youtube_bindings"] = filteredPorts
	}

	if target, ok := doc["target"].(obj); ok && target != nil && idx.toCanonical != nil {
		if uid := text(target["userid"]); uid != "" {
			target["userid"] = idx.canonical(uid)
		}
	}

	// Recompute non-duplicate summary counts for video and userid pages from journal.sqlite
	// so shared pre-fork historical segments are never double-counted in Reports.vue totals.
	if db != nil && (kind == "video" || kind == "userid") {
		_ = attempt(func() {
			tx := must(db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true}))
			defer tx.Rollback()
			if kind == "video" {
				vid := text(doc["videoid"])
				cands := collect(must(tx.QueryContext(ctx, `SELECT uuid FROM fed_segments WHERE origin=? AND active=1 AND votes>-2 AND video=?
					AND NOT EXISTS (SELECT 1 FROM objects l WHERE l.origin=? AND l.object='segment/'||fed_segments.uuid)`, server, vid, s.url)))
				var ids []string
				for _, r := range cands {
					ids = append(ids, text(r["uuid"]))
				}
				present, _ := s.existingLocalTableUUIDs(ctx, "sponsorTimes", ids)
				delta := 0
				for _, id := range ids {
					if !present[id] {
						delta++
					}
				}
				doc["submissions"] = delta
				doc["ignored"] = 0
				doc["hidden"] = 0
			} else if kind == "userid" {
				uid := text(doc["userid"])
				_, allIDs := idx.expand(uid)
				args := make([]any, 0, len(allIDs)+2)
				args = append(args, server)
				for _, id := range allIDs {
					args = append(args, id)
				}
				args = append(args, s.url)
				cands := collect(must(tx.QueryContext(ctx, `SELECT uuid FROM fed_segments WHERE origin=? AND active=1 AND votes>-2 AND user IN (`+marks(len(allIDs))+`)
					AND NOT EXISTS (SELECT 1 FROM objects l WHERE l.origin=? AND l.object='segment/'||fed_segments.uuid)`, args...)))
				var ids []string
				for _, r := range cands {
					ids = append(ids, text(r["uuid"]))
				}
				present, _ := s.existingLocalTableUUIDs(ctx, "sponsorTimes", ids)
				delta := 0
				for _, id := range ids {
					if !present[id] {
						delta++
					}
				}
				if delta == 0 {
					// Zero out shared pre-fork view totals when all of the user's segments on this peer already exist locally.
					doc["views"] = 0
					doc["ignored_views"] = 0
				}
				doc["user_submissions"] = delta
				doc["user_ignored"] = 0
				doc["user_hidden"] = 0
			}
		})
	}
	return doc
}

func (s *service) fallbackJournalReport(ctx context.Context, server string, u *url.URL) (obj, bool) {
	db, err := s.readDB()
	if err != nil {
		return nil, false
	}
	var out obj
	err = attempt(func() {
		tx := must(db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true}))
		defer tx.Rollback()
		idx := s.loadIdentityIndex(tx)
		trimmed := strings.Trim(u.EscapedPath(), "/")
		parts := strings.Split(trimmed, "/")
		makeRecord := func(r obj) obj {
			start, _ := strconv.ParseFloat(fmt.Sprint(r["start"]), 64)
			end, _ := strconv.ParseFloat(fmt.Sprint(r["finish"]), 64)
			cat := text(r["category"])
			catLabel := siteCategoryLabels[cat]
			if catLabel == "" {
				catLabel = cat
			}
			uid := idx.canonical(text(r["user"]))
			uname := text(first(tx, "SELECT name FROM fed_names WHERE user=? AND name!='' ORDER BY updated_at DESC LIMIT 1", text(r["user"]))["name"])
			return obj{
				"timesubmitted": formatSiteTime(number(r["submitted_at"])),
				"videoid":       text(r["video"]),
				"starttime":     formatSiteClock(start),
				"endtime":       formatSiteClock(end),
				"length":        formatSiteClock(end - start),
				"votes":         fmt.Sprint(r["votes"]),
				"views":         "0",
				"category":      catLabel,
				"actiontype":    text(r["action"]),
				"hidden":        "0",
				"shadowhidden":  "0",
				"locked":        "0",
				"uuid":          text(r["uuid"]),
				"username":      nullable(uname),
				"userid":        uid,
				"description":   "",
				"useragent":     "",
				"duration":      "00:00.000",
				"vip":           false,
			}
		}
		allCols := strings.Fields("timesubmitted videoid starttime endtime length votes views category actiontype hidden shadowhidden uuid username userid")
		switch {
		case trimmed == "browser":
			rs := collect(must(tx.QueryContext(ctx, `SELECT * FROM fed_segments WHERE origin=? AND active=1 AND votes>-2 ORDER BY submitted_at DESC LIMIT 25`, server)))
			recs := make([]any, 0, len(rs))
			for _, r := range rs {
				recs = append(recs, makeRecord(r))
			}
			out = obj{"kind": "index", "records": recs, "columns": allCols, "filters": []string{}, "categories": siteCategoryLabels, "number": 1, "pages": 1, "locks": []any{}, "warnings": []any{}, "target": nil}
		case len(parts) == 2 && parts[0] == "video":
			vid, _ := url.PathUnescape(parts[1])
			rs := collect(must(tx.QueryContext(ctx, `SELECT * FROM fed_segments WHERE origin=? AND active=1 AND votes>-2 AND video=? ORDER BY submitted_at DESC LIMIT 25`, server, vid)))
			recs := make([]any, 0, len(rs))
			for _, r := range rs {
				recs = append(recs, makeRecord(r))
			}
			prs := collect(must(tx.QueryContext(ctx, `SELECT uuid,youtube,cid,CAST(votes AS TEXT) AS votes FROM fed_ports WHERE origin=? AND active=1 AND votes>-2 AND video=? ORDER BY cid,uuid LIMIT 25`, server, vid)))
			ports := make([]any, 0, len(prs))
			for _, p := range prs {
				ports = append(ports, p)
			}
			out = obj{"kind": "video", "videoid": vid, "submissions": len(recs), "ignored": 0, "hidden": 0, "records": recs, "columns": strings.Fields("timesubmitted starttime endtime length votes views category shadowhidden uuid username actiontype hidden userid"), "filters": strings.Fields("votes views category shadowhidden uuid username user actiontype"), "categories": siteCategoryLabels, "number": 1, "pages": 1, "locks": []any{}, "warnings": []any{}, "target": nil, "binding_page": 1, "binding_pages": 1, "youtube_bindings": ports}
		case len(parts) == 2 && parts[0] == "uuid":
			id, _ := url.PathUnescape(parts[1])
			t := first(tx, `SELECT * FROM fed_segments WHERE origin=? AND active=1 AND uuid=?`, server, id)
			if t == nil {
				out = obj{"kind": "missing"}
				return
			}
			vid := text(t["video"])
			start, _ := strconv.ParseFloat(fmt.Sprint(t["start"]), 64)
			target := makeRecord(t)
			rs := collect(must(tx.QueryContext(ctx, `SELECT * FROM fed_segments WHERE origin=? AND active=1 AND votes>-2 AND video=? ORDER BY submitted_at DESC LIMIT 25`, server, vid)))
			recs := make([]any, 0, len(rs))
			for _, r := range rs {
				recs = append(recs, makeRecord(r))
			}
			out = obj{"kind": "uuid", "videoid": vid, "target": target, "start": math.Max(0, math.Floor(start)-2), "submissions": len(recs), "ignored": 0, "hidden": 0, "records": recs, "columns": strings.Fields("timesubmitted starttime endtime length votes views category shadowhidden uuid username actiontype hidden userid"), "filters": strings.Fields("votes views category shadowhidden uuid username user actiontype"), "categories": siteCategoryLabels, "number": 1, "pages": 1, "locks": []any{}, "warnings": []any{}, "username": target["username"]}
		case len(parts) == 2 && parts[0] == "userid":
			uid, _ := url.PathUnescape(parts[1])
			canon, allIDs := idx.expand(uid)
			args := make([]any, 0, len(allIDs)+1)
			args = append(args, server)
			for _, a := range allIDs {
				args = append(args, a)
			}
			rs := collect(must(tx.QueryContext(ctx, `SELECT * FROM fed_segments WHERE origin=? AND active=1 AND votes>-2 AND user IN (`+marks(len(allIDs))+`) ORDER BY submitted_at DESC LIMIT 25`, args...)))
			recs := make([]any, 0, len(rs))
			for _, r := range rs {
				recs = append(recs, makeRecord(r))
			}
			var uname any
			for _, a := range allIDs {
				if n := text(first(tx, "SELECT name FROM fed_names WHERE origin=? AND user=? AND name!='' LIMIT 1", server, a)["name"]); n != "" {
					uname = n
					break
				}
			}
			out = obj{"kind": "userid", "userid": canon, "username": uname, "user_submissions": len(recs), "user_ignored": 0, "user_hidden": 0, "views": 0, "ignored_views": 0, "percent_ignored": 0, "percent_ignored_views": 0, "vip": false, "warnings": []any{}, "locks": []any{}, "target": nil, "records": recs, "columns": strings.Fields("timesubmitted videoid starttime endtime length votes views category shadowhidden uuid actiontype hidden"), "filters": strings.Fields("videoid votes views category shadowhidden uuid actiontype"), "categories": siteCategoryLabels, "number": 1, "pages": 1}
		}
	})
	if err != nil || out == nil {
		return nil, false
	}
	return s.deduplicatePeerReport(ctx, server, out), true
}
