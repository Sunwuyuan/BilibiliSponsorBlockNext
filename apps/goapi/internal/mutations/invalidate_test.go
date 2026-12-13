package mutations

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestEdgePurgeDeduplicationAndRetry(t *testing.T) {
	p := newEdgePurger(map[string]any{"cloudflareCache": map[string]any{"enabled": true, "zoneId": "test-zone", "apiToken": "test-token", "purgeMinIntervalMs": 1, "purgeBatchDelayMs": 10, "purgeRetryMs": 1}})
	done := make(chan struct{})
	var attempts atomic.Int32
	p.client.Transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		var body struct{ Tags []string }
		if r.URL.Path != "/client/v4/zones/test-zone/purge_cache" || r.Header.Get("Authorization") != "Bearer test-token" || json.NewDecoder(r.Body).Decode(&body) != nil || len(body.Tags) != 1 || body.Tags[0] != "sb-segments-abcd" {
			t.Errorf("unexpected purge request or tags %v", body.Tags)
		}
		res := `{"success":false}`
		if attempts.Add(1) == 2 {
			res = `{"success":true}`
			close(done)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(res))}, nil
	})
	p.enqueue("AbCd01")
	p.enqueue("abcd02")
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("purge retry missing")
	}
}
