package jobs

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"time"
)

// CID refresh already runs serially. Flush batches on its worker so cancellation
// covers both rate limiting and in-flight requests.
type edgePurge struct {
	cfg  object
	tags map[string]bool
	next time.Time
}

func (p *edgePurge) add(id string) {
	if p.cfg["enabled"] != true {
		return
	}
	if p.tags == nil {
		p.tags = map[string]bool{}
	}
	sum := sha256.Sum256([]byte(id))
	p.tags[fmt.Sprintf("sb-segments-%x", sum[:2])] = true
}

func (p *edgePurge) flush(ctx context.Context, final bool) error {
	batchSize, ok := integer(p.cfg["purgeBatchSize"])
	if !ok || batchSize < 1 {
		batchSize = 100
	}
	interval, ok := integer(p.cfg["purgeMinIntervalMs"])
	if !ok || interval < 0 {
		interval = 12000
	}
	retry, ok := integer(p.cfg["purgeRetryMs"])
	if !ok || retry < 0 {
		retry = 30000
	}
	for len(p.tags) > 0 {
		if delay := time.Until(p.next); delay > 0 {
			if !final {
				return nil
			}
			timer := time.NewTimer(delay)
			select {
			case <-ctx.Done():
				timer.Stop()
				return ctx.Err()
			case <-timer.C:
			}
		}
		tags := make([]string, 0)
		for tag := range p.tags {
			tags = append(tags, tag)
			if int64(len(tags)) >= batchSize {
				break
			}
		}
		p.next = time.Now().Add(time.Duration(interval) * time.Millisecond)
		if err := p.send(ctx, tags); err != nil {
			p.next = time.Now().Add(time.Duration(max(retry, interval)) * time.Millisecond)
			return err
		}
		for _, tag := range tags {
			delete(p.tags, tag)
		}
		if !final {
			return nil
		}
	}
	return nil
}

func (p *edgePurge) send(ctx context.Context, tags []string) error {
	zone, token := text(p.cfg, "zoneId"), text(p.cfg, "apiToken")
	if zone == "" || token == "" {
		return fmt.Errorf("missing Cloudflare zone or token")
	}
	body, err := json.Marshal(map[string][]string{"tags": tags})
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://api.cloudflare.com/client/v4/zones/"+url.PathEscape(zone)+"/purge_cache", bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	var result struct{ Success bool }
	if resp.StatusCode/100 != 2 || json.NewDecoder(io.LimitReader(resp.Body, 65536)).Decode(&result) != nil || !result.Success {
		return fmt.Errorf("Cloudflare purge failed (%s)", resp.Status)
	}
	return nil
}
