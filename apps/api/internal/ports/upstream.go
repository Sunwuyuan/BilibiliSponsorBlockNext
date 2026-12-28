package ports

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	shared "bsb/goapi/internal/cache"
)

type page struct {
	CID      json.Number
	Page     int
	Part     string
	Duration float64
}
type detail struct {
	Pages []page
	Owner struct {
		Mid  json.Number
		Name string
	}
	Title   string
	Pubdate int64
}
type segment struct {
	UUID, Category, ActionType string
	Description                *string
	Segment                    []float64
	Votes                      int
	Locked                     any
	VideoDuration              float64
}

func (s service) fetch(ctx context.Context, address string, timeout time.Duration) ([]byte, int, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "GET", address, nil)
	if err != nil {
		return nil, 0, err
	}
	res, err := s.client.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return nil, res.StatusCode, errors.New("upstream HTTP error")
	}
	const limit = 8 << 20
	data, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if len(data) > limit {
		return nil, 200, errors.New("upstream response too large")
	}
	return data, 200, err
}

type viewCall struct {
	done   chan struct{}
	detail *detail
}
type viewQueue struct {
	mu       sync.Mutex
	inflight map[string]*viewCall
	gate     chan struct{}
	next     time.Time
	interval time.Duration
}

func newViewQueue(interval time.Duration) *viewQueue {
	return &viewQueue{inflight: map[string]*viewCall{}, gate: make(chan struct{}, 1), interval: interval}
}

// Coalesce concurrent requests for a BV and space completed View API requests.
func (q *viewQueue) load(ctx context.Context, id string, fetch func() *detail) *detail {
	q.mu.Lock()
	if call := q.inflight[id]; call != nil {
		q.mu.Unlock()
		select {
		case <-call.done:
			return call.detail
		case <-ctx.Done():
			return nil
		}
	}
	call := &viewCall{done: make(chan struct{})}
	q.inflight[id] = call
	q.mu.Unlock()
	defer func() { q.mu.Lock(); delete(q.inflight, id); close(call.done); q.mu.Unlock() }()
	select {
	case q.gate <- struct{}{}:
	case <-ctx.Done():
		return nil
	}
	defer func() { <-q.gate }()
	if delay := time.Until(q.next); delay > 0 {
		timer := time.NewTimer(delay)
		defer timer.Stop()
		select {
		case <-timer.C:
		case <-ctx.Done():
			return nil
		}
	}
	call.detail = fetch()
	q.next = time.Now().Add(q.interval)
	return call.detail
}
func (s service) bili(ctx context.Context, id string) *detail {
	return s.views.load(ctx, id, func() *detail { return s.fetchBili(ctx, id) })
}
func (s service) fetchBili(ctx context.Context, id string) *detail {
	store := shared.FromContext(ctx)
	key := "video.detail.v2.videoID." + id
	_ = store.Invalidate(ctx, key)
	base := text(s.cfg["bilibiliApiURL"])
	if base == "" {
		base = "https://api.bilibili.com"
	}
	for _, host := range slices.Compact([]string{base, text(s.cfg["bilibiliFallbackApiURL"])}) {
		if host == "" {
			continue
		}
		raw, _, err := s.fetch(ctx, strings.TrimRight(host, "/")+"/x/web-interface/view?bvid="+url.QueryEscape(id), 20*time.Second)
		var data struct {
			Code *int
			Data *detail
		}
		if err == nil && json.Unmarshal(raw, &data) == nil && data.Code != nil && *data.Code == 0 && data.Data != nil && data.Data.Owner.Mid != "" && data.Data.Pages != nil {
			d := data.Data
			pages := make([]params, 0, len(d.Pages))
			for _, p := range d.Pages {
				pages = append(pages, params{"cid": p.CID.String(), "page": p.Page, "part": p.Part, "duration": p.Duration})
			}
			encoded, err := json.Marshal(params{"videoId": id, "authorId": d.Owner.Mid.String(), "authorName": d.Owner.Name, "title": d.Title, "published": d.Pubdate, "page": pages})
			if err == nil {
				_ = store.Set(ctx, key, encoded, 0)
			}
			return data.Data
		}
	}
	return nil
}
func stringsList(v any) []string {
	if a, ok := v.([]string); ok {
		return a
	}
	a, _ := v.([]any)
	out := []string{}
	for _, x := range a {
		out = append(out, text(x))
	}
	return out
}
func jsonString(v any) string { b, _ := json.Marshal(v); return string(b) }
func (s service) sponsor(ctx context.Context, id string, required []string) ([]segment, error) {
	cats := []string{}
	actions := []string{}
	allowed := map[string][]string{}
	defs, _ := s.cfg["categories"].(map[string]any)
	for _, cat := range stringsList(s.cfg["categoryList"]) {
		d, _ := defs[cat].(map[string]any)
		a := stringsList(d["actions"])
		if d["enabled"] != true || d["sponsorBlock"] != true || len(a) == 0 {
			continue
		}
		cats = append(cats, cat)
		allowed[cat] = a
		for _, act := range a {
			if !slices.Contains(actions, act) {
				actions = append(actions, act)
			}
		}
	}
	if len(cats) == 0 {
		return []segment{}, nil
	}
	if required == nil {
		required = []string{}
	}
	q := url.Values{"videoID": {id}, "categories": {jsonString(cats)}, "actionTypes": {jsonString(actions)}, "requiredSegments": {jsonString(required)}}
	raw, code, err := s.fetch(ctx, "https://sponsor.ajay.app/api/skipSegments?"+q.Encode(), 10*time.Second)
	if code == 404 {
		return []segment{}, nil
	}
	if err != nil {
		return nil, err
	}
	var items []segment
	if json.Unmarshal(raw, &items) != nil || items == nil {
		return nil, errors.New("invalid SponsorBlock response")
	}
	return slices.DeleteFunc(items, func(i segment) bool { return !slices.Contains(allowed[i.Category], i.ActionType) }), nil
}

var iso = regexp.MustCompile(`P(?:([\d.]+)Y)?(?:([\d.]+)M)?(?:([\d.]+)W)?(?:([\d.]+)D)?T(?:([\d.]+)H)?(?:([\d.]+)M)?(?:([\d.]+)S)?`)
var canonical = regexp.MustCompile(`(?i)<link rel="canonical" href="([^"]+)"`)
var durationMeta = regexp.MustCompile(`(?i)<meta itemprop="duration" content="([^"]+)"`)
var youtubeID = regexp.MustCompile(`^[A-Za-z0-9_-]{11}$`)

func seconds(v string) float64 {
	parts := iso.FindStringSubmatch(v)
	if parts == nil {
		return 0
	}
	var total float64
	for i, m := range []float64{31536000, 2628000, 604800, 86400, 3600, 60, 1} {
		total += number(parts[i+1]) * m
	}
	return total
}
func (s service) duration(ctx context.Context, id string) float64 {
	if !youtubeID.MatchString(id) {
		return 0
	}
	if key := text(s.cfg["youtubeDataApiKey"]); key != "" {
		q := url.Values{"id": {id}, "part": {"contentDetails"}, "key": {key}}
		raw, _, err := s.fetch(ctx, "https://www.googleapis.com/youtube/v3/videos?"+q.Encode(), 5*time.Second)
		var data struct {
			Items []struct {
				ID             string
				ContentDetails struct{ Duration string }
			}
		}
		if err == nil && json.Unmarshal(raw, &data) == nil {
			for _, item := range data.Items {
				if item.ID == id {
					if n := seconds(item.ContentDetails.Duration); n > 0 {
						return n
					}
				}
			}
		}
	}
	address := "https://www.youtube.com/watch?v=" + id
	raw, _, err := s.fetch(ctx, address, 8*time.Second)
	if err != nil {
		return 0
	}
	head, _, _ := strings.Cut(string(raw), "</head>")
	link := canonical.FindStringSubmatch(head)
	m := durationMeta.FindStringSubmatch(head)
	if len(link) == 2 && link[1] == address && len(m) == 2 {
		return seconds(m[1])
	}
	return 0
}
func (s service) sources(ctx context.Context, bvid, yt string) (*detail, []segment, error) {
	ch := make(chan *detail, 1)
	go func() { ch <- s.bili(ctx, bvid) }()
	items, err := s.sponsor(ctx, yt, nil)
	return <-ch, items, err
}
func (s service) sourceDuration(ctx context.Context, id string, items []segment) float64 {
	var sum, n float64
	for _, v := range items {
		if v.VideoDuration > 0 {
			sum += v.VideoDuration
			n++
		}
	}
	if n > 0 {
		return sum / n
	}
	return s.duration(ctx, id)
}
func equal(values ...float64) bool { return slices.Max(values)-slices.Min(values) < 2 }
func (d *detail) pageDuration(cid string) (float64, bool) {
	for _, p := range d.Pages {
		if p.CID.String() == cid {
			return p.Duration, true
		}
	}
	return 0, false
}
