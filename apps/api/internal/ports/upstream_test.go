package ports

import (
	"encoding/json"
	"io"
	"net/http"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestEdgePurge(t *testing.T) {
	const video = "BV1xx411c7mD"
	done := make(chan bool, 1)
	p := newPurgeQueue(map[string]any{"cloudflareCache": map[string]any{"enabled": true, "zoneId": "zone", "apiToken": "token", "purgeBatchDelayMs": 1}})
	p.client = &http.Client{Transport: transport(func(r *http.Request) (*http.Response, error) {
		var body struct{ Tags []string }
		err := json.NewDecoder(r.Body).Decode(&body)
		done <- err == nil && len(body.Tags) == 1 && body.Tags[0] == "sb-segments-"+hash(video, 1)[:4] && r.URL.Path == "/client/v4/zones/zone/purge_cache" && r.Header.Get("Authorization") == "Bearer token" && r.Method == "POST"
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"success":true}`))}, nil
	})}
	p.enqueue(video)
	select {
	case ok := <-done:
		if !ok {
			t.Fatal("unexpected Cloudflare purge request")
		}
	case <-time.After(time.Second):
		t.Fatal("no Cloudflare purge request")
	}
}

func TestYouTubeDurationFallback(t *testing.T) {
	const id = "abcABC123_-"
	const watch = "https://www.youtube.com/watch?v=" + id
	for _, test := range []struct {
		name, api, head string
		want            float64
		calls           []string
	}{
		{"Data API duration", `{"items":[{"id":"abcABC123_-","contentDetails":{"duration":"PT1M20.5S"}}]}`, "", 80.5, []string{"www.googleapis.com"}},
		{"canonical watch page", `{"items":[]}`, `<link rel="canonical" href="` + watch + `"><meta itemprop="duration" content="PT2M1S">`, 121, []string{"www.googleapis.com", "www.youtube.com"}},
		{"other canonical video", `null`, `<link rel="canonical" href="https://www.youtube.com/watch?v=another"><meta itemprop="duration" content="PT2M1S">`, 0, []string{"www.googleapis.com", "www.youtube.com"}},
	} {
		t.Run(test.name, func(t *testing.T) {
			var calls []string
			s := service{cfg: map[string]any{"youtubeDataApiKey": "test"}, client: &http.Client{Transport: transport(func(r *http.Request) (*http.Response, error) {
				calls = append(calls, r.URL.Host)
				body := test.head
				if r.URL.Host == "www.googleapis.com" {
					body = test.api
					if r.URL.Query().Get("id") != id || r.URL.Query().Get("part") != "contentDetails" || r.URL.Query().Get("key") != "test" {
						t.Errorf("invalid Data API parameters")
					}
				}
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body))}, nil
			})}}
			if got := s.duration(t.Context(), id); got != test.want || !reflect.DeepEqual(calls, test.calls) {
				t.Fatalf("duration %v, requests %v", got, calls)
			}
		})
	}
}
