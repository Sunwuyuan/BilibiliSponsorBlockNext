package votes

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"log"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"bsb/goapi/internal/cache"
	"bsb/goapi/internal/identity"
	"bsb/goapi/internal/status/metrics"
)

func lock(ctx context.Context, b ballot) (func(), bool) {
	noop := func() {}
	client := metrics.RedisClient(ctx)
	if client == nil {
		return noop, true
	}
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return noop, true
	}
	token := hex.EncodeToString(raw[:])
	key := "voteOnSponsorTime:" + b.id + "." + b.actor
	ok, err := client.SetNX(ctx, key, token, 20*time.Second).Result()
	if err != nil {
		return noop, true
	}
	return func() {
		client.Eval(context.WithoutCancel(ctx), `if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) end`, []string{key}, token)
	}, ok
}
func (h *service) invalidate(ctx context.Context, s segment) {
	digest := s.digest
	if len(digest) < 4 {
		digest = identity.Hash(s.video, 1)
	}
	prefix := strings.ToLower(digest[:4])
	if h.purge != nil {
		h.purge.enqueue("sb-segments-" + prefix)
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	target := cache.SegmentTarget{VideoID: s.video, CID: s.cid, HashedVideoID: digest, Service: s.service, ReputationUserID: s.owner}
	if err := cache.FromContext(ctx).InvalidateSegments(ctx, target); err != nil {
		log.Printf("vote cache invalidation: %v", err)
	}
}

type purger struct {
	mu      sync.Mutex
	tags    map[string]bool
	running bool
	last    time.Time
	cfg     object
}

func newPurger(cfg object) *purger {
	c, _ := cfg["cloudflareCache"].(object)
	if c["enabled"] != true || text(c["zoneId"]) == "" || text(c["apiToken"]) == "" {
		return nil
	}
	return &purger{cfg: c, tags: map[string]bool{}}
}
func (p *purger) enqueue(tag string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.tags[tag] = true
	if !p.running {
		p.running = true
		time.AfterFunc(max(p.delay("purgeBatchDelayMs", 1000), time.Until(p.last.Add(p.delay("purgeMinIntervalMs", 12000)))), p.flush)
	}
}
func (p *purger) delay(key string, ms float64) time.Duration {
	return max(time.Millisecond, time.Duration(number(p.cfg, key, ms))*time.Millisecond)
}
func (p *purger) flush() {
	p.mu.Lock()
	p.last = time.Now()
	var tags []string
	for k := range p.tags {
		tags = append(tags, k)
		delete(p.tags, k)
		if len(tags) >= int(number(p.cfg, "purgeBatchSize", 100)) {
			break
		}
	}
	p.mu.Unlock()
	data, _ := json.Marshal(map[string][]string{"tags": tags})
	req, err := http.NewRequest("POST", "https://api.cloudflare.com/client/v4/zones/"+url.PathEscape(text(p.cfg["zoneId"]))+"/purge_cache", bytes.NewReader(data))
	success := false
	if err == nil {
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+text(p.cfg["apiToken"]))
		client := http.Client{Timeout: 10 * time.Second}
		res, err := client.Do(req)
		if err == nil {
			var ack struct{ Success bool }
			success = res.StatusCode/100 == 2 && json.NewDecoder(res.Body).Decode(&ack) == nil && ack.Success
			res.Body.Close()
		}
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	delay := p.delay("purgeMinIntervalMs", 12000)
	if !success {
		for _, tag := range tags {
			p.tags[tag] = true
		}
		delay = max(delay, p.delay("purgeRetryMs", 30000))
	}
	if len(p.tags) > 0 {
		time.AfterFunc(delay, p.flush)
	} else {
		p.running = false
	}
}
