package cid

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"math"
	"math/rand/v2"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/redis/go-redis/v9"
)

type videoPage struct {
	CID      json.Number `json:"cid"`
	Page     int         `json:"page"`
	Duration float64     `json:"duration"`
	Part     string      `json:"part"`
}

func (p *videoPage) UnmarshalJSON(data []byte) error {
	var raw struct {
		CID, Page, Duration float64
		Part                string
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	if !(raw.CID >= 1 && raw.CID <= 9007199254740991 && math.Trunc(raw.CID) == raw.CID) || !(raw.Page >= 1 && raw.Page <= 9007199254740991 && math.Trunc(raw.Page) == raw.Page) || !(raw.Duration > 0) {
		return errors.New("invalid_video_metadata")
	}
	*p = videoPage{json.Number(strconv.FormatInt(int64(raw.CID), 10)), int(raw.Page), raw.Duration, raw.Part}
	return nil
}

type previewSource interface {
	pages(context.Context, string) ([]videoPage, error)
	fingerprint(context.Context, string, string, float64) (Fingerprint, error)
	bytesRead() int
}
type sourceFactory func(map[string]any, *redis.Client) previewSource
type upstream struct {
	config map[string]any
	budget *reportBudget
}

func newUpstream(cfg map[string]any, _ *redis.Client) previewSource { return &upstream{config: cfg} }
func (u *upstream) bytesRead() int {
	if u.budget == nil {
		return 0
	}
	u.budget.mu.Lock()
	defer u.budget.mu.Unlock()
	return u.budget.received
}
func (u *upstream) fingerprint(ctx context.Context, video, id string, d float64) (Fingerprint, error) {
	return FetchFingerprint(ctx, u.config, video, id, d)
}
func (u *upstream) pages(ctx context.Context, video string) ([]videoPage, error) {
	u.budget, _ = ctx.Value(budgetKey{}).(*reportBudget)
	raw, err := fetchBilibiliAPI(ctx, u.config, "/x/player/pagelist", url.Values{"bvid": {video}})
	if err != nil {
		return nil, err
	}
	var pages []videoPage
	if json.Unmarshal(raw, &pages) != nil || len(pages) == 0 {
		return nil, errors.New("invalid_video_metadata")
	}
	return pages, nil
}

func fetchBilibiliAPI(ctx context.Context, cfg map[string]any, path string, params url.Values) (json.RawMessage, error) {
	section, _ := cfg["cidReplacement"].(map[string]any)
	bases := []string{text(cfg["bilibiliApiURL"]), text(cfg["bilibiliFallbackApiURL"])}
	if text(section["apiProxyURL"]) != "" {
		bases = []string{"https://api.bilibili.com"}
	}
	for i, base := range bases {
		base = strings.TrimRight(strings.TrimSpace(base), "/")
		if base == "" || i > 0 && base == strings.TrimRight(strings.TrimSpace(bases[0]), "/") {
			continue
		}
		body, err := fetchBilibili(ctx, cfg, base+path+"?"+params.Encode(), "api", 512<<10)
		if err != nil {
			if ctx.Err() != nil || strings.HasPrefix(err.Error(), "bilibili_rate_limit") {
				return nil, err
			}
			continue
		}
		var res struct {
			Code *int
			Data json.RawMessage
		}
		if json.Unmarshal(body, &res) != nil || res.Code == nil {
			continue
		}
		switch *res.Code {
		case -101, -352, -401, -403, -412, -509, -799:
			if err := bilibiliCooldown(ctx, ""); err != nil {
				return nil, err
			}
			return nil, errors.New("bilibili_rate_limited")
		case 0:
			if len(res.Data) > 0 && string(res.Data) != "null" {
				return res.Data, nil
			}
		}
	}
	return nil, errors.New("bilibili_api_unavailable")
}

func fetchBilibili(ctx context.Context, config map[string]any, target, kind string, limit int) ([]byte, error) {
	b, _ := ctx.Value(budgetKey{}).(*reportBudget)
	if b == nil {
		return nil, errors.New("bilibili_rate_limit_unavailable")
	}
	c, _ := config["cidReplacement"].(map[string]any)
	u, err := url.Parse(target)
	if err != nil || u.User != nil || u.Hostname() == "" || u.Scheme != "https" && u.Scheme != "http" {
		return nil, errors.New("invalid_preview_url")
	}
	if kind == "cdn" {
		if u.Port() != "" || !strings.HasSuffix(strings.ToLower(u.Hostname()), ".hdslb.com") {
			return nil, errors.New("invalid_preview_host")
		}
		u.Scheme = "https"
	} else if kind != "api" {
		return nil, errors.New("invalid_preview_url")
	}
	for attempt := 0; attempt < 3; attempt++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		b.mu.Lock()
		allowance := min(limit, (12<<20)-b.reserved)
		if allowance > 0 {
			b.reserved += allowance
		}
		b.mu.Unlock()
		if allowance <= 0 {
			return nil, errors.New("preview_byte_budget_exceeded")
		}
		if err := pace(ctx, kind); err != nil {
			return nil, err
		}
		tr := http.DefaultTransport.(*http.Transport).Clone()
		tr.DisableKeepAlives = true
		tr.ForceAttemptHTTP2 = false
		tr.TLSNextProto = map[string]func(string, *tls.Conn) http.RoundTripper{}
		proxy := text(c["apiProxyURL"])
		if kind == "cdn" {
			proxy = ""
			tr.Proxy = nil
			if attempt > 0 {
				proxy = text(c["cdnFallbackProxyURL"])
			}
			switch text(c["cdnTLSMaxVersion"]) {
			case "TLSv1.2":
				tr.TLSClientConfig = &tls.Config{MinVersion: tls.VersionTLS12, MaxVersion: tls.VersionTLS12}
			case "TLSv1.3", "":
			default:
				return nil, errors.New("invalid_cdn_tls_version")
			}
		}
		if strings.TrimSpace(proxy) != "" {
			p, err := url.Parse(strings.TrimSpace(proxy))
			if err != nil || p.Hostname() == "" || (p.Scheme != "https" && p.Scheme != "http") || (p.Path != "" && p.Path != "/") || p.RawQuery != "" || p.Fragment != "" {
				return nil, errors.New("invalid_bilibili_proxy")
			}
			tr.Proxy = http.ProxyURL(p)
		}
		client := http.Client{Transport: tr, Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		req, err := http.NewRequestWithContext(ctx, "GET", u.String(), nil)
		if err != nil {
			return nil, errors.New("invalid_preview_url")
		}
		req.Header.Set("User-Agent", "Mozilla/5.0")
		req.Header.Set("Referer", "https://www.bilibili.com/")
		resp, err := client.Do(req)
		transferErr := err
		retry := transient(err)
		if err == nil {
			data, readErr := io.ReadAll(io.LimitReader(resp.Body, int64(allowance)+1))
			resp.Body.Close()
			tr.CloseIdleConnections()
			switch resp.StatusCode {
			case 401, 403, 412, 429:
				if err := bilibiliCooldown(ctx, resp.Header.Get("Retry-After")); err != nil {
					return nil, err
				}
				return nil, errors.New("bilibili_rate_limited")
			case 500, 502, 503, 504:
				retry = true
			}
			if len(data) > allowance {
				return nil, errors.New("preview_byte_budget_exceeded")
			}
			if readErr == nil && resp.StatusCode >= 200 && resp.StatusCode < 300 {
				b.mu.Lock()
				b.received += len(data)
				b.reserved -= allowance - len(data)
				b.mu.Unlock()
				return data, nil
			}
			transferErr = readErr
			retry = retry || transient(readErr)
		} else {
			tr.CloseIdleConnections()
		}
		if !retry || attempt == 2 {
			var netErr net.Error
			if errors.As(transferErr, &netErr) && netErr.Timeout() && ctx.Err() == nil {
				return nil, errors.New("preview_request_timeout")
			}
			return nil, errors.New("preview_unavailable")
		}
		if err := sleep(ctx, time.Duration(700+rand.IntN(350))*time.Millisecond); err != nil {
			return nil, err
		}
	}
	return nil, errors.New("preview_unavailable")
}

func transient(err error) bool {
	if err == nil {
		return false
	}
	var dns *net.DNSError
	var ne net.Error
	return errors.As(err, &dns) || errors.As(err, &ne) && ne.Timeout() || errors.Is(err, syscall.ECONNRESET) || errors.Is(err, syscall.ECONNABORTED) || errors.Is(err, syscall.EPIPE) || errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, io.EOF)
}
