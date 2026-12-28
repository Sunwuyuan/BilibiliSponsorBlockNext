package federation

import (
	"net/url"
	"strconv"
)

// Only transport failures trigger failover. A rejected signature, a fork or
// an incompatible operation at the source must stay visible to the operator.
func (s *service) syncWithFallback(source string, read peerReader) (error, bool) {
	offline := false
	err := attempt(func() {
		s.syncPeer(source, func(u, path string, limit int64, post obj) (any, error) {
			v, e := read(u, path, limit, post)
			offline = e != nil
			return v, e
		})
	})
	if err == nil || !offline || s.ctx.Err() != nil {
		return err, false
	}
	var relays []obj
	s.locked(func() {
		blocked := s.blocked(s.db)
		if blocked[source] {
			return
		}
		for _, p := range rows(s.db, `SELECT p.url,p.key,p.mode FROM peers p JOIN settings s ON s.k='supportsRelay:'||p.url WHERE p.key IS NOT NULL AND p.url!=? ORDER BY p.error IS NOT NULL, p.mode='trusted' DESC,p.url`, source) {
			if !blocked[text(p["url"])] {
				relays = append(relays, p)
			}
		}
	})
	for _, p := range relays {
		if s.ctx.Err() != nil {
			break
		}
		via := text(p["url"])
		if attempt(func() { s.syncReplica(source, via, text(p["key"]), read) }) == nil {
			return nil, true
		}
	}
	return err, false
}

func (s *service) syncReplica(source, via, relayKey string, read peerReader) {
	defer s.enforceIntegrity(via)
	// A relay cannot supply an identity for a trusted peer. For a new ordinary
	// origin only an explicitly trusted directory may attest its first key.
	checkRoute := func() obj {
		blocked := s.blocked(s.db)
		check(!blocked[source] && !blocked[via])
		p := first(s.db, "SELECT key,mode FROM peers WHERE url=?", source)
		check(p != nil && (p["key"] != nil || p["mode"] == "normal" && first(s.db, "SELECT mode FROM peers WHERE url=? AND key=?", via, relayKey)["mode"] == "trusted"))
		return p
	}
	s.locked(func() { checkRoute() })
	e := must(read(via, prefix+"/replica?origin="+url.QueryEscape(source), 65536, nil)).(obj)
	b := e["body"].(obj)
	verifyIntegrity(valid(relayKey, "replica", b, e["sig"]), "invalid replica signature")
	check(b["url"] == via && b["origin"] == source)
	height, key := number(b["height"]), text(b["key"])
	check(publicID.MatchString(key) && publicID.MatchString(text(b["headId"])))
	s.locked(func() {
		p := checkRoute()
		check((p["key"] == nil || p["key"] == key) && height > number(last(s.db, source)["seq"]))
	})
	s.pullPages(source, via, key, height, b["headId"], read)
	s.locked(func() { set(s.db, "relay:"+source, via) })
}

// Check a previously observed source checkpoint even when a replica offers
// a longer chain. Never replace the source's own advertised height or ID.
func checkCheckpoint(db store, source string, seq int64, id any) {
	if text(setting(db, "remoteHeight:"+source)) == strconv.FormatInt(seq, 10) {
		if expected := text(setting(db, "remoteHead:"+source)); expected != "" && id != expected {
			panic(integrityFailure(forkDetected))
		}
	}
}
