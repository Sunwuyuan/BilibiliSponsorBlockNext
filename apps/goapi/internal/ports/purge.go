package ports

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"sync"
	"time"
)

// Coalesce tag invalidations across port submissions, votes and refreshes.
type purgeQueue struct {
	mu                     sync.Mutex
	pending                map[string]bool
	running                bool
	last                   time.Time
	client                 *http.Client
	zone, token            string
	batch                  int
	delay, interval, retry time.Duration
}

func newPurgeQueue(cfg map[string]any) *purgeQueue {
	c, _ := cfg["cloudflareCache"].(map[string]any)
	if c["enabled"] != true || text(c["zoneId"]) == "" || text(c["apiToken"]) == "" {
		return nil
	}
	setting := func(key string, fallback int) int {
		if v := c[key]; v != nil {
			return int(number(v))
		}
		return fallback
	}
	ms := func(key string, fallback int) time.Duration {
		return time.Duration(setting(key, fallback)) * time.Millisecond
	}
	return &purgeQueue{client: http.DefaultClient, pending: map[string]bool{}, zone: text(c["zoneId"]), token: text(c["apiToken"]), batch: max(1, setting("purgeBatchSize", 100)), delay: ms("purgeBatchDelayMs", 1000), interval: ms("purgeMinIntervalMs", 12000), retry: ms("purgeRetryMs", 30000)}
}
func (p *purgeQueue) enqueue(id string) {
	if p == nil {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.pending["sb-segments-"+hash(id, 1)[:4]] = true
	if !p.running {
		p.running = true
		time.AfterFunc(max(p.delay, time.Until(p.last.Add(p.interval))), p.flush)
	}
}
func (p *purgeQueue) flush() {
	p.mu.Lock()
	tags := make([]string, 0, min(p.batch, len(p.pending)))
	for tag := range p.pending {
		tags = append(tags, tag)
		delete(p.pending, tag)
		if len(tags) == p.batch {
			break
		}
	}
	p.last = time.Now()
	p.mu.Unlock()
	success := p.send(tags)
	p.mu.Lock()
	defer p.mu.Unlock()
	delay := p.delay
	if !success {
		for _, tag := range tags {
			p.pending[tag] = true
		}
		delay = p.retry
	}
	if len(p.pending) > 0 {
		time.AfterFunc(max(delay, time.Until(p.last.Add(p.interval))), p.flush)
	} else {
		p.running = false
	}
}
func (p *purgeQueue) send(tags []string) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	body, _ := json.Marshal(map[string][]string{"tags": tags})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://api.cloudflare.com/client/v4/zones/"+url.PathEscape(p.zone)+"/purge_cache", bytes.NewReader(body))
	if err != nil {
		return false
	}
	req.Header.Set("Authorization", "Bearer "+p.token)
	req.Header.Set("Content-Type", "application/json")
	res, err := p.client.Do(req)
	if err != nil {
		return false
	}
	defer res.Body.Close()
	var ack struct{ Success bool }
	return res.StatusCode/100 == 2 && json.NewDecoder(res.Body).Decode(&ack) == nil && ack.Success
}
