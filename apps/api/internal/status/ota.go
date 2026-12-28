package status

import (
	"context"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"math"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

//go:generate cp ../../../extension/ota/servers.json servers.json
//go:embed sponsorRegex.json
var sponsorRegex json.RawMessage

//go:embed servers.json
var servers json.RawMessage

const maxBytes = 256 * 1024
const github = "https://api.github.com/repos/hanydd/BilibiliSponsorBlock"

var shaPattern = regexp.MustCompile(`^[a-f0-9]{40}$`)
var namePattern = regexp.MustCompile(`^[a-z][a-zA-Z0-9]{0,63}\.json$`)
var invalidOTA = errors.New("invalid OTA snapshot")

type treeEntry struct {
	Path, Type, Mode, SHA string
	Size                  int
}

func fetchJSON(ctx context.Context, client *http.Client, path string, v any) error {
	req, err := http.NewRequestWithContext(ctx, "GET", github+path, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "BilibiliSponsorBlock-OTA")
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 || res.ContentLength > maxBytes {
		return invalidOTA
	}
	b, err := io.ReadAll(io.LimitReader(res.Body, maxBytes+1))
	if err != nil {
		return err
	}
	if len(b) > maxBytes || !utf8.Valid(b) {
		return invalidOTA
	}
	return json.Unmarshal(b, v)
}
func tree(ctx context.Context, client *http.Client, ref string) ([]treeEntry, error) {
	var t struct {
		Truncated *bool
		Tree      []treeEntry
	}
	if err := fetchJSON(ctx, client, "/git/trees/"+ref, &t); err != nil {
		return nil, err
	}
	if t.Truncated == nil || *t.Truncated || t.Tree == nil {
		return nil, invalidOTA
	}
	for _, e := range t.Tree {
		if !shaPattern.MatchString(e.SHA) || e.Path == "" || e.Mode == "" || e.Type == "" {
			return nil, invalidOTA
		}
	}
	return t.Tree, nil
}
func safeValue(v any, depth int) bool {
	if depth > 32 {
		return false
	}
	switch v := v.(type) {
	case map[string]any:
		for k, child := range v {
			if k == "constructor" || k == "prototype" || k == "__proto__" || !safeValue(child, depth+1) {
				return false
			}
		}
	case []any:
		for _, child := range v {
			if !safeValue(child, depth+1) {
				return false
			}
		}
	}
	return true
}
func downloadFile(ctx context.Context, client *http.Client, e treeEntry) (object, error) {
	var blob struct{ Encoding, Content string }
	if err := fetchJSON(ctx, client, "/git/blobs/"+e.SHA, &blob); err != nil {
		return nil, err
	}
	if blob.Encoding != "base64" {
		return nil, invalidOTA
	}
	b, err := base64.StdEncoding.DecodeString(blob.Content)
	if err != nil || len(b) != e.Size || !utf8.Valid(b) {
		return nil, invalidOTA
	}
	var v object
	if err := json.Unmarshal(b, &v); err != nil {
		return nil, err
	}
	version, ok := v["schemaVersion"].(float64)
	_, dataOK := v["data"].(map[string]any)
	if !ok || version < 1 || version != math.Trunc(version) || !dataOK || !safeValue(v, 2) {
		return nil, invalidOTA
	}
	return object{"data": v["data"], "schemaVersion": version}, nil
}
func downloadOTA(client *http.Client) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	root, err := tree(ctx, client, "master")
	if err != nil {
		return nil, err
	}
	var ref string
	for _, e := range root {
		if e.Path == "ota" && e.Type == "tree" && e.Mode == "040000" {
			ref = e.SHA
			break
		}
	}
	if ref == "" {
		return nil, invalidOTA
	}
	entries, err := tree(ctx, client, ref)
	if err != nil {
		return nil, err
	}
	var files []treeEntry
	for _, e := range entries {
		if !strings.HasSuffix(e.Path, ".json") {
			continue
		}
		if !namePattern.MatchString(e.Path) || e.Type != "blob" || (e.Mode != "100644" && e.Mode != "100755") || e.Path == "constructor.json" || e.Path == "prototype.json" || e.Size < 1 || e.Size > 64*1024 {
			return nil, invalidOTA
		}
		files = append(files, e)
	}
	if len(files) < 1 || len(files) > 32 {
		return nil, invalidOTA
	}
	configs := object{}
	type result struct {
		name  string
		value object
		err   error
	}
	ch := make(chan result, 4)
	for i := 0; i < len(files); i += 4 {
		batch := files[i:min(i+4, len(files))]
		for _, e := range batch {
			go func(e treeEntry) {
				v, err := downloadFile(ctx, client, e)
				ch <- result{strings.TrimSuffix(e.Path, ".json"), v, err}
			}(e)
		}
		for range batch {
			res := <-ch
			if res.err != nil {
				return nil, res.err
			}
			configs[res.name] = res.value
		}
	}
	body, err := json.Marshal(object{"schemaVersion": 1, "configs": configs})
	if len(body) > maxBytes {
		return nil, invalidOTA
	}
	return body, err
}

type otaCache struct {
	mu       sync.Mutex
	body     []byte
	next     time.Time
	refresh  chan struct{}
	download func() ([]byte, error)
}

func (c *otaCache) get(ctx context.Context) []byte {
	c.mu.Lock()
	if c.refresh == nil && !time.Now().Before(c.next) {
		c.refresh = make(chan struct{})
		go func() {
			b, err := c.download()
			if err != nil {
				slog.Warn("OTA config refresh failed", "error", err)
			}
			c.mu.Lock()
			defer c.mu.Unlock()
			if err == nil {
				c.body = b
				c.next = time.Now().Add(time.Hour)
			} else {
				c.next = time.Now().Add(15 * time.Minute)
			}
			close(c.refresh)
			c.refresh = nil
		}()
	}
	body, refresh := c.body, c.refresh
	c.mu.Unlock()
	if body == nil && refresh != nil {
		select {
		case <-ctx.Done():
			return nil
		case <-refresh:
			c.mu.Lock()
			body = c.body
			c.mu.Unlock()
		}
	}
	return body
}
func registerOTA(mux *http.ServeMux, config object) {
	bundled, _ := json.Marshal(object{"schemaVersion": 1, "configs": object{"sponsorRegex": sponsorRegex, "servers": servers}})
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	cache := otaCache{download: func() ([]byte, error) { return downloadOTA(client) }}
	enabled := config["enabled"] == true
	useBundle := config["bundled"] == true
	if enabled && !useBundle {
		go cache.get(context.Background())
	}
	mux.HandleFunc("GET /api/ota", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if !enabled {
			jsonResponse(w, 503, object{"error": "ota_disabled"})
			return
		}
		body := bundled
		if !useBundle {
			body = cache.get(r.Context())
		}
		if body == nil {
			jsonResponse(w, 503, object{"error": "ota_unavailable"})
			return
		}
		w.Header().Set("Cache-Control", "public, max-age=300")
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_, _ = w.Write(body)
	})
}
