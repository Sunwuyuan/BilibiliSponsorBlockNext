package mutations

import (
	"bytes"
	"context"
	"encoding/json"
	"log"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"bsb/goapi/internal/cache"
	"bsb/goapi/internal/identity"
)

type edgePurger struct {
	mu      sync.Mutex
	cfg     map[string]any
	pending map[string]bool
	running bool
	last    time.Time
	client  *http.Client
}

func newEdgePurger(config map[string]any) *edgePurger {
	cfg, _ := config["cloudflareCache"].(map[string]any)
	if cfg["enabled"] != true || text(cfg, "apiToken") == "" || text(cfg, "zoneId") == "" {
		return nil
	}
	return &edgePurger{cfg: cfg, pending: map[string]bool{}, client: &http.Client{Timeout: 10 * time.Second}}
}
func (p *edgePurger) enqueue(hash string) {
	if p == nil {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.pending["sb-segments-"+strings.ToLower(hash[:min(4, len(hash))])] = true
	if !p.running {
		p.running = true
		p.schedule("purgeBatchDelayMs", 1000)
	}
}
func (p *edgePurger) schedule(key string, fallback int) {
	delay := time.Duration(number(p.cfg, key, fallback)) * time.Millisecond
	interval := time.Duration(number(p.cfg, "purgeMinIntervalMs", 12000)) * time.Millisecond
	time.AfterFunc(max(delay, time.Until(p.last.Add(interval))), p.flush)
}
func (p *edgePurger) flush() {
	p.mu.Lock()
	var tags []string
	for k := range p.pending {
		tags = append(tags, k)
		delete(p.pending, k)
		if len(tags) >= number(p.cfg, "purgeBatchSize", 100) {
			break
		}
	}
	p.last = time.Now()
	p.mu.Unlock()
	ok := p.send(tags)
	p.mu.Lock()
	defer p.mu.Unlock()
	if !ok {
		for _, k := range tags {
			p.pending[k] = true
		}
		p.schedule("purgeRetryMs", 30000)
	} else if len(p.pending) > 0 {
		p.schedule("purgeBatchDelayMs", 1000)
	} else {
		p.running = false
	}
}
func (p *edgePurger) send(tags []string) bool {
	payload, _ := json.Marshal(map[string][]string{"tags": tags})
	req, err := http.NewRequest("POST", "https://api.cloudflare.com/client/v4/zones/"+url.PathEscape(text(p.cfg, "zoneId"))+"/purge_cache", bytes.NewReader(payload))
	if err != nil {
		return false
	}
	req.Header.Set("Authorization", "Bearer "+text(p.cfg, "apiToken"))
	req.Header.Set("Content-Type", "application/json")
	res, err := p.client.Do(req)
	if err != nil {
		return false
	}
	defer res.Body.Close()
	var ack struct{ Success bool }
	return res.StatusCode/100 == 2 && json.NewDecoder(res.Body).Decode(&ack) == nil && ack.Success
}

func (h handlers) invalidate(ctx context.Context, target cache.SegmentTarget) {
	if target.HashedVideoID == "" {
		target.HashedVideoID = identity.Hash(target.VideoID, 1)
	}
	h.edge.enqueue(target.HashedVideoID)
	ctx = context.WithoutCancel(ctx)
	store := cache.FromContext(ctx)
	if err := store.InvalidateSegments(ctx, target); err != nil {
		log.Print("segment cache invalidation failed")
	}
}
