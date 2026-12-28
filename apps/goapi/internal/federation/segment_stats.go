package federation

import (
	"crypto/ed25519"
	"crypto/rand"
	"database/sql"
	"errors"
	"math"
	"net/url"
	"strconv"
	"time"
)

// Only the latest absolute measurements are retained. A replacement moves
// the UUID past every cursor that has already consumed its previous value.
const statsSchema = `CREATE TABLE IF NOT EXISTS stats_out (
 revision INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT UNIQUE NOT NULL,
 video TEXT NOT NULL, cid TEXT NOT NULL, segment INTEGER NOT NULL, digest TEXT NOT NULL,
 views INTEGER, duration REAL, through_id INTEGER NOT NULL DEFAULT 0);`

const statsReceiverSchema = `CREATE TABLE IF NOT EXISTS stats_cursor (
 origin TEXT NOT NULL, epoch TEXT NOT NULL, revision INTEGER NOT NULL, active INTEGER NOT NULL,
 synced INTEGER NOT NULL, PRIMARY KEY(origin,epoch));
 CREATE TABLE IF NOT EXISTS stats_in (
 origin TEXT NOT NULL, epoch TEXT NOT NULL, uuid TEXT NOT NULL, segment INTEGER NOT NULL,
 views INTEGER, duration REAL, PRIMARY KEY(origin,epoch,uuid));
 CREATE INDEX IF NOT EXISTS stats_uuid ON stats_in(origin,uuid);
 CREATE UNIQUE INDEX IF NOT EXISTS stats_active ON stats_cursor(origin) WHERE active=1;`

const statsPageSize = 256
const statsBytes = 512 << 10

var ErrStatsBaseline = errors.New("missing segment statistics baseline")

// A full upstream row supersedes all view changes through its own fence.
// The upstream cursor and the signed object are committed in this same batch.
func (b *BridgeBatch) ObserveMeasuredSegment(user string, at int64, id, video, cid string, start, end float64, category, action string, votes int64, views *int64, duration float64, through int64) error {
	if !validSegmentFields(id, video, cid, category, action) {
		return nil
	}
	var prev obj
	if err := attempt(func() { prev = first(b.tx, `SELECT segment,through_id FROM stats_out WHERE uuid=?`, id) }); err != nil {
		return err
	}
	changed, err := b.ObserveSegment(user, at, id, video, cid, start, end, category, action, votes)
	if err != nil {
		return err
	}
	return attempt(func() {
		current := first(b.tx, `SELECT user,digest FROM emitted WHERE object=?`, "segment/"+id)
		if current == nil || current["user"] != user {
			return
		}
		var seq int64
		if prev != nil {
			seq = number(prev["segment"])
			through = max(through, prev["through_id"].(int64))
		}
		if changed {
			seq = b.headSeq
		}
		var count any
		if views != nil {
			count = *views
		}
		saveStats(b.tx, id, video, cid, seq, text(current["digest"]), count, duration, through)
	})
}

func (b *BridgeBatch) ResetSegmentStats() error {
	return attempt(func() {
		exec(b.tx, "DELETE FROM stats_out")
		set(b.tx, "statsEpoch", rand.Text())
	})
}

func (b *BridgeBatch) ApplyViewDelta(uuid string, id, delta int64) error {
	missing := false
	err := attempt(func() {
		r := first(b.tx, `SELECT * FROM stats_out WHERE uuid=?`, uuid)
		if r == nil {
			// Pre-fork, hidden and withdrawn records have no public baseline.
			missing = first(b.tx, `SELECT 1 FROM emitted WHERE object=?`, "segment/"+uuid) != nil
			return
		}
		if id <= r["through_id"].(int64) {
			return
		}
		if r["views"] == nil {
			missing = true
			return
		}
		views := number(r["views"]) + delta
		if views < 0 || views > maxInt {
			missing = true
			return
		}
		// Keep the row fence separate from delta IDs: different upstream
		// transactions may commit out of ID order.
		exec(b.tx, `INSERT OR REPLACE INTO stats_out(uuid,video,cid,segment,digest,views,duration,through_id)
		 SELECT uuid,video,cid,segment,digest,?,duration,through_id FROM stats_out WHERE uuid=?`, views, uuid)
	})
	if missing {
		return ErrStatsBaseline
	}
	return err
}

func initStats(db store) {
	exec(db, statsSchema)
	if setting(db, "statsEpoch") == nil {
		set(db, "statsEpoch", rand.Text())
	}
}

func statsRevision(db store) int64 {
	return number(first(db, `SELECT coalesce((SELECT seq FROM sqlite_sequence WHERE name='stats_out'),0) AS n`)["n"])
}

func statsDescriptor(db store) obj {
	return obj{"v": 1, "epoch": setting(db, "statsEpoch"), "revision": statsRevision(db)}
}

func saveStats(db store, id, video, cid string, seq int64, hash string, views any, duration float64, through int64) {
	var seconds any
	if duration > 0 && !math.IsInf(duration, 0) {
		seconds = duration
	}
	if views != nil {
		check(number(views) >= 0)
	}
	// Avoid allocating revisions for unchanged scans. through_id is private
	// upstream bookkeeping and is never included in a signed page.
	exec(db, `INSERT OR REPLACE INTO stats_out(uuid,video,cid,segment,digest,views,duration,through_id)
	 SELECT ?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM stats_out WHERE uuid=? AND video=? AND cid=?
	 AND segment=? AND digest=? AND views IS ? AND duration IS ? AND through_id=?)`,
		id, video, cid, seq, hash, views, seconds, through, id, video, cid, seq, hash, views, seconds, through)
}

func statsPage(db store, origin string, key ed25519.PrivateKey, height int64, head any, q url.Values) obj {
	after := cursor(q, "after", 0)
	nonce := q.Get("nonce")
	check(after >= 0 && len(nonce) >= 16 && len(nonce) <= 64 && uuid.MatchString(nonce))
	revision := statsRevision(db)
	check(after <= revision)
	batch := rows(db, `SELECT revision,uuid,video,cid,segment,digest,views,duration FROM stats_out WHERE revision>? ORDER BY revision LIMIT ?`, after, statsPageSize+1)
	items := make([]any, 0, min(len(batch), statsPageSize))
	size := 0
	for i, r := range batch {
		size += len(jsonBytes(r))
		if i == statsPageSize || size > statsBytes-4096 {
			break
		}
		items = append(items, r)
	}
	end := revision
	if len(items) < len(batch) {
		end = number(items[len(items)-1].(obj)["revision"])
	}
	body := obj{"v": 1, "origin": origin, "epoch": setting(db, "statsEpoch"), "nonce": nonce,
		"height": height, "headId": head, "after": after, "end": end, "revision": revision, "items": items}
	return obj{"body": body, "sig": sign(key, "segmentStats", body)}
}

// A stats error is isolated from the signed operation chain. In particular
// an old/unavailable stats endpoint cannot ban an otherwise healthy peer.
func (s *service) syncStats(server, key string, desc obj, read peerReader) {
	capability, ok := desc["segmentStats"].(obj)
	if !ok {
		return
	}
	err := attempt(func() {
		check(number(capability["v"]) == 1)
		epoch := text(capability["epoch"])
		check(uuid.MatchString(epoch))
		goal := number(capability["revision"])
		check(goal >= 0)
		var after int64
		var ready, active bool
		s.locked(func() {
			ready = number(last(s.db, server)["seq"]) == number(desc["height"]) && setting(s.db, "materializedVersion") == "2"
			if state := first(s.db, `SELECT revision,active FROM stats_cursor WHERE origin=? AND epoch=?`, server, epoch); state != nil {
				after, active = number(state["revision"]), number(state["active"]) == 1
			}
		})
		if !ready || active && after == goal {
			return
		}
		check(after <= goal)
		// Bounded work per network tick. Both normal pages and an unfinished
		// initial snapshot resume from their last committed cursor.
		for i := 0; i < 64 && s.ctx.Err() == nil; i++ {
			nonce := rand.Text()
			path := prefix + "/segmentStats?after=" + strconv.FormatInt(after, 10) + "&nonce=" + nonce
			env := must(read(server, path, statsBytes, nil)).(obj)
			b := env["body"].(obj)
			check(valid(key, "segmentStats", b, env["sig"]) && b["origin"] == server && b["nonce"] == nonce && b["epoch"] == epoch && number(b["v"]) == 1)
			check(number(b["after"]) == after && number(b["revision"]) >= goal)
			// If the event chain advanced during the request, catch it up first.
			if number(b["height"]) > number(desc["height"]) {
				return
			}
			check(number(b["height"]) == number(desc["height"]) && b["headId"] == desc["headId"])
			s.locked(func() { s.applyStats(server, key, b) })
			after, goal = number(b["end"]), number(b["revision"])
			if after == goal {
				return
			}
		}
	})
	s.locked(func() {
		if err != nil {
			set(s.db, "statsError:"+server, "segment statistics unavailable or invalid")
		} else if setting(s.db, "statsError:"+server) != nil {
			exec(s.db, "DELETE FROM settings WHERE k=?", "statsError:"+server)
		}
	})
}

func (s *service) applyStats(server, key string, b obj) {
	items := b["items"].([]any)
	epoch := text(b["epoch"])
	after, end, high := number(b["after"]), number(b["end"]), number(b["revision"])
	check(len(items) <= statsPageSize && after >= 0 && after <= end && end <= high && (end > after || end == high))
	transact(s.ctx, s.db, func(tx *sql.Tx) {
		check(!s.blocked(tx)[server] && first(tx, "SELECT key FROM peers WHERE url=?", server)["key"] == key)
		l := last(tx, server)
		check(number(l["seq"]) == number(b["height"]) && l["id"] == b["headId"])
		state := first(tx, `SELECT revision,active FROM stats_cursor WHERE origin=? AND epoch=?`, server, epoch)
		check(state == nil && after == 0 || state != nil && number(state["revision"]) == after)
		if state == nil {
			exec(tx, `DELETE FROM stats_in WHERE origin=? AND epoch IN (SELECT epoch FROM stats_cursor WHERE origin=? AND active=0)`, server, server)
			exec(tx, `DELETE FROM stats_cursor WHERE origin=? AND active=0`, server)
		}
		prev := after
		for _, item := range items {
			r := item.(obj)
			v := number(r["revision"])
			check(v > prev && v <= end && uuid.MatchString(text(r["uuid"])) && bounded(r["video"], 128) && bounded(r["cid"], 32))
			prev = v
			if r["views"] != nil {
				check(number(r["views"]) >= 0)
			}
			if r["duration"] != nil {
				d := r["duration"].(float64)
				check(d > 0 && !math.IsInf(d, 0))
			}
			// A bridge upgraded after pruning may only have the canonical
			// object digest. Resolve it against the already verified chain.
			seg := first(tx, `SELECT f.seq,o.digest FROM fed_segments f JOIN objects o ON o.origin=f.origin AND o.object='segment/'||f.uuid AND o.seq=f.seq
			 WHERE f.origin=? AND f.uuid=? AND f.video=? AND f.cid=? AND f.active=1 AND f.votes>-2`, server, r["uuid"], r["video"], r["cid"])
			check(seg != nil && r["digest"] == seg["digest"] && (number(r["segment"]) == number(seg["seq"]) || number(r["segment"]) == 0))
			exec(tx, `INSERT OR REPLACE INTO stats_in(origin,epoch,uuid,segment,views,duration) VALUES(?,?,?,?,?,?)`, server, epoch, r["uuid"], seg["seq"], r["views"], r["duration"])
		}
		check(end == high || prev == end)
		active := state != nil && number(state["active"]) == 1
		if end == high && !active {
			exec(tx, `DELETE FROM stats_in WHERE origin=? AND epoch<>?`, server, epoch)
			exec(tx, `DELETE FROM stats_cursor WHERE origin=? AND epoch<>?`, server, epoch)
			active = true
		}
		exec(tx, `INSERT OR REPLACE INTO stats_cursor VALUES(?,?,?,?,?)`, server, epoch, end, active, time.Now().UnixMilli())
	})
}
