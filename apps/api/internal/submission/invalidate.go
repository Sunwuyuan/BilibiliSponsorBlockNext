package submission

import (
	"bytes"
	"context"
	"encoding/json"
	"log"
	"net/http"
	"net/url"
	"sync"
	"time"

	"bsb/goapi/internal/cache"
	"bsb/goapi/internal/identity"
)

func (in *input) cacheTarget(user string) cache.SegmentTarget {
	return cache.SegmentTarget{VideoID: in.video, CID: in.cid, ReputationUserID: user}
}
func (h *handler) invalidate(ctx context.Context, targets map[cache.SegmentTarget]bool) {
	for target := range targets {
		if err := cache.FromContext(ctx).InvalidateSegments(ctx, target); err != nil {
			log.Printf("submission cache invalidation: %v", err)
		}
		if h.purge != nil {
			h.purge.add("sb-segments-" + identity.Hash(target.VideoID, 1)[:4])
		}
	}
}

type purger struct {
	mu      sync.Mutex
	cfg     object
	pending map[string]bool
	running bool
	last    time.Time
}

func newPurger(cfg object) *purger {
	c, _ := cfg["cloudflareCache"].(object)
	if c["enabled"] != true || text(c["zoneId"]) == "" || text(c["apiToken"]) == "" {
		return nil
	}
	return &purger{cfg: c, pending: map[string]bool{}}
}
func (p *purger) delay(key string, ms int) time.Duration {
	return max(time.Millisecond, time.Duration(number(p.cfg, key, float64(ms)))*time.Millisecond)
}
func (p *purger) add(tag string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.pending[tag] = true
	if p.running {
		return
	}
	p.running = true
	time.AfterFunc(max(p.delay("purgeBatchDelayMs", 1000), time.Until(p.last.Add(p.delay("purgeMinIntervalMs", 12000)))), p.flush)
}
func (p *purger) flush() {
	p.mu.Lock()
	tags := []string{}
	for k := range p.pending {
		tags = append(tags, k)
		delete(p.pending, k)
		if len(tags) >= int(number(p.cfg, "purgeBatchSize", 100)) {
			break
		}
	}
	p.last = time.Now()
	p.mu.Unlock()
	payload, _ := json.Marshal(map[string][]string{"tags": tags})
	req, err := http.NewRequest("POST", "https://api.cloudflare.com/client/v4/zones/"+url.PathEscape(text(p.cfg["zoneId"]))+"/purge_cache", bytes.NewReader(payload))
	success := false
	if err == nil {
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+text(p.cfg["apiToken"]))
		resp, e := client.Do(req)
		if e == nil {
			var ack struct{ Success bool }
			success = resp.StatusCode/100 == 2 && json.NewDecoder(resp.Body).Decode(&ack) == nil && ack.Success
			resp.Body.Close()
		}
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	delay := p.delay("purgeMinIntervalMs", 12000)
	if !success {
		log.Print("submission edge cache purge failed; queued for retry")
		for _, tag := range tags {
			p.pending[tag] = true
		}
		delay = max(delay, p.delay("purgeRetryMs", 30000))
	}
	if len(p.pending) > 0 {
		time.AfterFunc(delay, p.flush)
	} else {
		p.running = false
	}
}
