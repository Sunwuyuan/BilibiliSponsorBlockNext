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

	"bsb/goapi/internal/browser"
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
		trimmed := strings.Trim(u.EscapedPath(), "/")
		parts := strings.Split(trimmed, "/")
		kind, video, user := "index", "", ""
		q := u.Query()
		out = obj{"locks": []any{}, "warnings": []any{}, "target": nil, "categories": browser.Labels}
		switch {
		case trimmed == "browser":
		case len(parts) == 2 && parts[0] == "video":
			kind, video = "video", must(url.PathUnescape(parts[1]))
		case len(parts) == 2 && parts[0] == "uuid":
			id, _ := url.PathUnescape(parts[1])
			t := first(db, `SELECT video FROM fed_segments WHERE origin=? AND active=1 AND votes>-2 AND uuid=?`, server, id)
			if t == nil {
				out = obj{"kind": "missing"}
				return
			}
			kind, video = "uuid", text(t["video"])
		case len(parts) == 2 && parts[0] == "userid":
			kind, user = "userid", s.loadIdentityIndex(db).canonical(must(url.PathUnescape(parts[1])))
		default:
			out = nil
			return
		}
		recs := must(s.browserRecords(ctx, server, video, user))
		if kind == "video" || kind == "uuid" {
			out["videoid"], out["submissions"], out["ignored"], out["hidden"] = video, len(recs), 0, 0
		}
		switch kind {
		case "video":
			ports := must(s.browserPorts(ctx, server, video))
			slices.SortFunc(ports, browser.Order{Key: "cid"}.Compare)
			n, p, off := browser.Bounds(q.Get("bindings"), len(ports), browser.Size)
			out["binding_page"], out["binding_pages"], out["youtube_bindings"] = n, p, ports[off:min(off+browser.Size, len(ports))]
		case "uuid":
			id := must(url.PathUnescape(parts[1]))
			for _, row := range recs {
				if row["uuid"] == id {
					out["target"], out["username"] = browser.Format(row), row["username"]
					out["start"] = math.Max(0, math.Floor(row["starttime"].(float64))-2)
					break
				}
			}
			if out["target"] == nil {
				out = obj{"kind": "missing"}
				return
			}
		case "userid":
			out["userid"], out["user_submissions"], out["user_ignored"], out["user_hidden"] = user, len(recs), 0, 0
			out["views"], out["views_partial"], out["percent_ignored"] = nil, len(recs) > 0, 0
			if len(recs) > 0 {
				if total, ok := browser.CompleteViews(recs); ok {
					out["views"], out["views_partial"] = total, false
				}
				out["username"] = recs[0]["username"]
			}
		}
		columns, filters := browser.Columns(kind)
		recs = browser.Filter(recs, q, filters)
		slices.SortFunc(recs, browser.Sort(q.Get("sort"), columns).Compare)
		n, p, off := browser.Bounds(q.Get("page"), len(recs), browser.Size)
		recs = recs[off:min(off+browser.Size, len(recs))]
		for i, row := range recs {
			recs[i] = browser.Format(row)
		}
		out["kind"], out["columns"], out["filters"], out["records"], out["number"], out["pages"] = kind, columns, filters, recs, n, p
	})
	if err != nil || out == nil {
		return nil, false
	}
	return out, true
}
