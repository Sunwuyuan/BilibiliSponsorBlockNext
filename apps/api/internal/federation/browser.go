package federation

import (
	"context"
	"database/sql"
	"net/http"
	"slices"
	"strings"
)

// BrowserRecords reads the same public projection as playback. Local UUIDs win
// even when the local version is hidden or would fail the requested filters.
func BrowserRecords(ctx context.Context, mux *http.ServeMux, video, user string) ([]obj, error) {
	s := serviceFor(mux)
	if s == nil {
		return nil, nil
	}
	return s.browserRecords(ctx, "", video, user)
}

func (s *service) browserRecords(ctx context.Context, peer, video, user string) ([]obj, error) {
	where := []string{"1=1"}
	var args []any
	if peer != "" {
		where = append(where, "origin=?")
		args = append(args, peer)
	}
	if video != "" {
		where = append(where, "video=?")
		args = append(args, video)
	}
	if user != "" {
		db, err := s.readDB()
		if err != nil {
			return nil, err
		}
		if err := attempt(func() {
			_, ids := s.loadIdentityIndex(db).expand(user)
			where = append(where, "user IN ("+marks(len(ids))+")")
			args = append(args, userArgs(ids)...)
		}); err != nil {
			return nil, err
		}
	}
	segments, err := s.queryRemoteSegments(ctx, strings.Join(where, " AND "), args...)
	if err != nil {
		return nil, err
	}
	segments, err = withoutLocal(ctx, s, "sponsorTimes", segments, func(seg SharedSegment) string { return seg.UUID })
	if err != nil {
		return nil, err
	}
	names, err := s.browserNames(ctx, segments)
	if err != nil {
		return nil, err
	}
	rows := make([]obj, 0, len(segments))
	for _, seg := range segments {
		var views, duration any
		if seg.Views != nil {
			views = *seg.Views
		}
		if seg.Duration > 0 {
			duration = seg.Duration
		}
		rows = append(rows, obj{
			"origin": seg.Origin, "uuid": seg.UUID, "videoid": seg.Video, "cid": seg.CID,
			"userid": seg.User, "username": nullable(names[seg.User]), "timesubmitted": seg.SubmittedAt,
			"starttime": seg.Start, "endtime": seg.End, "length": seg.End - seg.Start,
			"category": seg.Category, "actiontype": seg.Action, "votes": seg.Votes,
			"hidden": 0, "shadowhidden": 0, "views": views, "duration": duration, "locked": nil,
		})
	}
	return rows, nil
}

// Resolve names in batches, including trusted account aliases. Avoid one
// network or database lookup per row when sorting the whole index by name.
func (s *service) browserNames(ctx context.Context, segments []SharedSegment) (map[string]string, error) {
	names := map[string]string{}
	if len(segments) == 0 {
		return names, nil
	}
	db, err := s.readDB()
	if err != nil {
		return nil, err
	}
	err = attempt(func() {
		tx := must(db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true}))
		defer tx.Rollback()
		idx := s.loadIdentityIndex(tx)
		var ids []string
		seen := map[string]bool{}
		for _, seg := range segments {
			if seen[seg.User] || idx.deniedName[seg.User] {
				continue
			}
			seen[seg.User] = true
			ids = append(ids, seg.User)
		}
		names = s.localUserNames(ctx, ids)
		for batch := range slices.Chunk(ids, 128) {
			var users []any
			for _, id := range batch {
				if names[id] != "" {
					continue
				}
				_, aliases := idx.expand(id)
				users = append(users, userArgs(aliases)...)
			}
			if len(users) == 0 {
				continue
			}
			for _, r := range collect(must(tx.QueryContext(ctx, `SELECT origin,user,name FROM fed_names WHERE user IN (`+marks(len(users))+`) AND name!='' ORDER BY origin IN (SELECT url FROM peers WHERE mode='trusted') DESC, updated_at DESC,seq DESC,origin`, users...))) {
				raw := text(r["user"])
				id := idx.canonical(raw)
				if !idx.blocked[text(r["origin"])] && !idx.deniedName[raw] && names[id] == "" {
					names[id] = text(r["name"])
				}
			}
		}
	})
	return names, err
}

func BrowserPorts(ctx context.Context, mux *http.ServeMux, video string) ([]obj, error) {
	s := serviceFor(mux)
	if s == nil {
		return nil, nil
	}
	return s.browserPorts(ctx, "", video)
}

func (s *service) browserPorts(ctx context.Context, peer, video string) ([]obj, error) {
	where, args := "video=?", []any{video}
	if peer != "" {
		where += " AND origin=?"
		args = append(args, peer)
	}
	ports, err := s.queryRemotePorts(ctx, where, args...)
	if err != nil {
		return nil, err
	}
	ports, err = withoutLocal(ctx, s, "portVideo", ports, func(p SharedPort) string { return p.UUID })
	if err != nil {
		return nil, err
	}
	rows := make([]obj, 0, len(ports))
	for _, p := range ports {
		rows = append(rows, obj{"origin": p.Origin, "uuid": p.UUID, "youtube": p.Youtube, "cid": p.CID, "votes": p.Votes})
	}
	return rows, nil
}

func BrowserOrigins(ctx context.Context, mux *http.ServeMux, uuid string) ([]string, error) {
	s := serviceFor(mux)
	if s == nil {
		return nil, nil
	}
	db, err := s.readDB()
	if err != nil {
		return nil, err
	}
	var origins []string
	err = attempt(func() {
		idx := s.loadIdentityIndex(db)
		for _, r := range collect(must(db.QueryContext(ctx, `SELECT origin,user FROM fed_segments WHERE uuid=? AND active=1 AND votes>-2 AND origin!=? ORDER BY origin`, uuid, s.url))) {
			origin, user := text(r["origin"]), text(r["user"])
			if !idx.blocked[origin] && !idx.deniedSub[user] && !idx.deniedSub[idx.canonical(user)] {
				origins = append(origins, origin)
			}
		}
	})
	return origins, err
}
