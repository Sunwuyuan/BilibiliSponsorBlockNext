package federation

import (
	"bytes"
	"context"
	"crypto/tls"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

var reserved = func() []netip.Prefix {
	var r []netip.Prefix
	for _, s := range strings.Fields("0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 192.0.2.0/24 192.88.99.0/24 192.168.0.0/16 198.18.0.0/15 198.51.100.0/24 203.0.113.0/24 224.0.0.0/3") {
		r = append(r, netip.MustParsePrefix(s))
	}
	return r
}()

func publicIP(ip netip.Addr) bool {
	ip = ip.Unmap()
	if !ip.Is4() {
		return false
	}
	for _, p := range reserved {
		if p.Contains(ip) {
			return false
		}
	}
	return true
}

type peerStatus int

func (s peerStatus) Error() string { return fmt.Sprintf("HTTP %d", s) }
func (s *service) readPeer(server, path string, limit int64, post obj) (any, error) {
	if !origin(server) {
		return nil, invalid
	}
	host := must(url.Parse(server)).Hostname()
	ctx, cancel := context.WithTimeout(s.ctx, 15*time.Second)
	defer cancel()
	ips, e := net.DefaultResolver.LookupNetIP(ctx, "ip4", host)
	if e != nil {
		return nil, e
	}
	if len(ips) == 0 {
		return nil, invalid
	}
	for _, ip := range ips {
		if !publicIP(ip) {
			return nil, invalid
		}
	}
	transport := &http.Transport{DisableKeepAlives: true, DisableCompression: true, TLSClientConfig: &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12}, DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "tcp4", net.JoinHostPort(ips[0].String(), "443"))
	}}
	client := http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	method := "GET"
	var body io.Reader
	if post != nil {
		method = "POST"
		body = bytes.NewReader(jsonBytes(post))
	}
	req, e := http.NewRequestWithContext(ctx, method, server+path, body)
	if e != nil {
		return nil, e
	}
	req.Header.Set("Content-Type", "application/json")
	res, e := client.Do(req)
	if e != nil {
		return nil, e
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return nil, peerStatus(res.StatusCode)
	}
	raw, e := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if e != nil {
		return nil, e
	}
	if int64(len(raw)) > limit {
		return nil, invalid
	}
	return parse(raw)
}
func (s *service) sessionReader(target string) (peerReader, func()) {
	var mu sync.Mutex
	var transport *http.Transport
	closeTransport := func() {
		mu.Lock()
		tr := transport
		transport = nil
		mu.Unlock()
		if tr != nil {
			tr.CloseIdleConnections()
		}
	}
	reader := func(server, path string, limit int64, post obj) (any, error) {
		if server != target {
			return s.readPeer(server, path, limit, post)
		}
		if !origin(server) {
			return nil, invalid
		}
		host := must(url.Parse(server)).Hostname()
		ctx, cancel := context.WithTimeout(s.ctx, 15*time.Second)
		defer cancel()
		mu.Lock()
		tr := transport
		mu.Unlock()
		if tr == nil {
			ips, e := net.DefaultResolver.LookupNetIP(ctx, "ip4", host)
			if e != nil {
				return nil, e
			}
			if len(ips) == 0 {
				return nil, invalid
			}
			for _, ip := range ips {
				if !publicIP(ip) {
					return nil, invalid
				}
			}
			pinned := ips[0].String()
			candidate := &http.Transport{
				MaxIdleConnsPerHost: 2,
				IdleConnTimeout:     30 * time.Second,
				DisableCompression:  true,
				TLSClientConfig:     &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12},
				DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
					return (&net.Dialer{}).DialContext(ctx, "tcp4", net.JoinHostPort(pinned, "443"))
				},
			}
			mu.Lock()
			if transport == nil {
				transport = candidate
			} else {
				candidate.CloseIdleConnections()
			}
			tr = transport
			mu.Unlock()
		}
		client := http.Client{Transport: tr, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		method := "GET"
		var body io.Reader
		if post != nil {
			method = "POST"
			body = bytes.NewReader(jsonBytes(post))
		}
		req, e := http.NewRequestWithContext(ctx, method, server+path, body)
		if e != nil {
			return nil, e
		}
		req.Header.Set("Content-Type", "application/json")
		res, e := client.Do(req)
		if e != nil {
			return nil, e
		}
		defer res.Body.Close()
		if res.StatusCode != 200 {
			return nil, peerStatus(res.StatusCode)
		}
		raw, e := io.ReadAll(io.LimitReader(res.Body, limit+1))
		if e != nil {
			return nil, e
		}
		if int64(len(raw)) > limit {
			return nil, invalid
		}
		return parse(raw)
	}
	return reader, closeTransport
}
func (s *service) locked(f func()) { s.mu.Lock(); defer s.mu.Unlock(); f() }
func (s *service) receive(server, key string, events []any) {
	s.receivePage(server, key, events, 0, nil)
}
func (s *service) receivePage(server, key string, events []any, height int64, head any) {
	s.receiveFrom(server, server, key, events, height, head)
}
func (s *service) receiveFrom(server, via, key string, events []any, height int64, head any) {
	segSet := map[string]bool{}
	portSet := map[string]bool{}
	var inv func(context.Context, []string, []string)
	transaction(s.db, func(tx *sql.Tx) {
		blocked := s.blocked(tx)
		check(!blocked[server] && !blocked[via])
		if via != server {
			p := first(tx, "SELECT key,mode FROM peers WHERE url=?", server)
			if p["key"] == nil {
				check(p["mode"] == "normal" && first(tx, "SELECT mode FROM peers WHERE url=?", via)["mode"] == "trusted")
				exec(tx, "UPDATE peers SET key=? WHERE url=?", key, server)
				set(tx, "introducedBy:"+server, via)
			} else {
				check(p["key"] == key)
			}
		}
		l := last(tx, server)
		seq, prev := number(l["seq"]), l["id"]
		for _, v := range events {
			e := v.(obj)
			b := e["body"].(obj)
			seq++
			_, hasPrev := b["prev"]
			verifyIntegrity(valid(key, "operation", b, e["sig"]), "invalid event signature")
			verifyIntegrity(hasPrev && b["origin"] == server && b["key"] == key && number(b["seq"]) == seq && b["prev"] == prev, "broken event chain")
			number(b["at"])
			d, _ := b["data"].(obj)
			switch text(b["kind"]) {
			case "segment":
				if vid := text(d["video"]); vid != "" {
					segSet[vid] = true
				}
			case "withdraw":
				if vid := text(first(tx, "SELECT video FROM fed_segments WHERE origin=? AND uuid=?", server, text(d["uuid"]))["video"]); vid != "" {
					segSet[vid] = true
				}
			case "port":
				if vid := text(d["video"]); vid != "" {
					portSet[vid] = true
				}
			case "unport":
				if vid := text(first(tx, "SELECT video FROM fed_ports WHERE origin=? AND uuid=?", server, text(d["uuid"]))["video"]); vid != "" {
					portSet[vid] = true
				}
			}
			prev = insert(tx, e)
			if via != server {
				checkCheckpoint(tx, server, seq, prev)
			}
			if seq == height && head != nil && prev != head {
				panic(integrityFailure(forkDetected))
			}
		}
		inv = s.invalidator
	})
	if inv != nil && (len(segSet) > 0 || len(portSet) > 0) && s.ctx.Err() == nil {
		segs := make([]string, 0, len(segSet))
		for v := range segSet {
			segs = append(segs, v)
		}
		ports := make([]string, 0, len(portSet))
		for v := range portSet {
			ports = append(ports, v)
		}
		s.workers.Go(func() { inv(s.ctx, segs, ports) })
	}
}
func (s *service) syncPeer(server string, read func(string, string, int64, obj) (any, error)) {
	defer s.enforceIntegrity(server)
	e := must(read(server, prefix+"/node", 65536, nil)).(obj)
	b := e["body"].(obj)
	key := text(b["key"])
	verifyIntegrity(valid(key, "node", b, e["sig"]), "invalid node signature")
	check(b["url"] == server)
	if number(b["v"]) != protocolVersion {
		panic(upgradeRequired)
	}
	checkFormat(b)
	height := number(b["height"])
	head, hasHead := b["headId"]
	_, versioned := b["format"]
	check(!versioned || hasHead)
	if hasHead {
		check(height == 0 && head == nil || height > 0 && publicID.MatchString(text(head)))
	}
	rev := number(b["rev"])
	s.locked(func() {
		p := first(s.db, "SELECT key FROM peers WHERE url=?", server)
		check(p != nil && (p["key"] == nil || p["key"] == key) && !s.blocked(s.db)[server])
	})
	blocks, hints := readDirectory(read, b, "blocks"), readDirectory(read, b, "peers")
	s.locked(func() {
		transaction(s.db, func(tx *sql.Tx) {
			p := first(tx, "SELECT * FROM peers WHERE url=?", server)
			check(p != nil && !s.blocked(tx)[server] && (p["key"] == nil || p["key"] == key))
			local := last(tx, server)
			if height < number(local["seq"]) {
				panic(rollbackDetected)
			}
			check(hasHead || setting(tx, "remoteHead:"+server) == nil)
			if hasHead && height == number(local["seq"]) && head != local["id"] {
				panic(integrityFailure(forkDetected))
			}
			check(rev >= number(p["rev"]))
			list := canonical(blocks)
			check(p["key"] == nil || setting(tx, "introducedBy:"+server) != nil || rev != number(p["rev"]) || list == p["blocks"])
			exec(tx, "DELETE FROM settings WHERE k=?", "introducedBy:"+server)
			exec(tx, "UPDATE peers SET key=?,blocks=?,rev=? WHERE url=?", key, list, rev, server)
			set(tx, "remoteHeight:"+server, strconv.FormatInt(height, 10))
			if b["relay"] == true {
				set(tx, "supportsRelay:"+server, "1")
			}
			s.learn(tx, server, hints)
			if hasHead {
				set(tx, "remoteHead:"+server, text(head))
			}
		})
	})
	s.pullPages(server, server, key, height, head, read)
	s.locked(func() { set(s.db, "relay:"+server, "") })
	s.syncStats(server, key, b, read)
}

func (s *service) pullPages(server, via, key string, height int64, head any, read peerReader) {
	for i := 0; i < 128; i++ {
		if s.ctx.Err() != nil {
			break
		}
		var cursor int64
		var blocked bool
		s.locked(func() {
			cursor = number(last(s.db, server)["seq"])
			bans := s.blocked(s.db)
			blocked = bans[server] || bans[via]
		})
		check(!blocked)
		if cursor >= height {
			break
		}
		path := prefix + "/feed?after=" + strconv.FormatInt(cursor, 10)
		if via != server {
			path += "&origin=" + url.QueryEscape(server)
		}
		page := must(read(via, path, 512<<10, nil)).([]any)
		check(len(page) > 0 && len(page) <= 96)
		// The source may have appended more events since signing /node.
		page = page[:min(int64(len(page)), height-cursor)]
		s.locked(func() { s.receiveFrom(server, via, key, page, height, head) })
	}
}
func attempt(f func()) (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("%v", r)
		}
	}()
	f()
	return nil
}

// Caller holds mu. Only one pull may advance a given origin at a time.
func (s *service) pull(server string, announce bool) <-chan struct{} {
	if running := s.pending[server]; running != nil {
		return running
	}
	done := make(chan struct{})
	if s.ctx.Err() != nil {
		close(done)
		return done
	}
	s.pending[server] = done
	s.workers.Go(func() {
		defer close(done)
		defer s.locked(func() { delete(s.pending, server) })
		attempt(func() {
			announced := false
			for s.ctx.Err() == nil {
				reader, closeSession := s.sessionReader(server)
				err, relayed := s.syncWithFallback(server, reader)
				closeSession()
				var more bool
				s.locked(func() {
					set(s.db, "lastPull:"+server, time.Now().UTC().Format("2006-01-02T15:04:05.000Z"))
					s.recordPull(server, err)
					if err == nil && !s.blocked(s.db)[server] {
						rem, pErr := strconv.ParseInt(text(setting(s.db, "remoteHeight:"+server)), 10, 64)
						if pErr == nil && number(last(s.db, server)["seq"]) < rem {
							more = true
						}
					}
				})
				if err == nil && !relayed && announce && !announced && server != s.url {
					announced = true
					var desc obj
					s.locked(func() {
						if !s.blocked(s.db)[server] {
							desc = s.descriptor()
						}
					})
					if desc != nil {
						_, e := s.readPeer(server, prefix+"/announce", 8192, desc)
						msg := ""
						if e != nil {
							msg = "announce failed"
						}
						s.locked(func() { set(s.db, "announceError:"+server, msg) })
					}
				}
				if !more {
					return
				}
				select {
				case <-s.ctx.Done():
					return
				case <-time.After(100 * time.Millisecond):
				}
			}
		})
	})
	return done
}
func (s *service) networkTick() {
	var list []obj
	s.locked(func() { list = peers(s.db) })
	var workers sync.WaitGroup
	defer workers.Wait()
	slots := make(chan struct{}, 4)
	for _, p := range list {
		if s.ctx.Err() != nil {
			return
		}
		if p["retry"] != nil && number(p["retry"]) > time.Now().Unix() {
			continue
		}
		u := text(p["url"])
		slots <- struct{}{}
		workers.Go(func() {
			defer func() { <-slots }()
			var done <-chan struct{}
			attempt(func() {
				s.locked(func() {
					if !s.blocked(s.db)[u] {
						done = s.pull(u, true)
					}
				})
			})
			if done != nil {
				<-done
			}
		})
	}
}
func peerError(err error) int {
	var status peerStatus
	if errors.As(err, &status) && status == 404 {
		return 404
	}
	return 502
}
