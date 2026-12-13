package cache

import (
	"context"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"bsb/goapi/internal/config"
	"github.com/redis/go-redis/v9"
)

func TestLoadedCategorySignature(t *testing.T) {
	// Expected values come from SHA-256(JSON.stringify(resolveCategories(input))) in Node.
	for _, tc := range []struct{ name, input, want string }{
		{"defaults", `{}`, "688a6d433132fb09"},
		{"custom-enabled-and-disabled", `{"categoryList":["intro","middle"],"categorySupport":{"zebra":["skip"],"middle":["mute"],"aardvark":["poi"]},"categories":{"zebra":{"enabled":false},"middle":{"minimumSkipDuration":1e-7},"beta":{"fullVideoPriority":-0,"actions":["full"]}}}`, "3a4a38b1288990b8"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "config.json")
			if err := os.WriteFile(path, []byte(tc.input), 0600); err != nil {
				t.Fatal(err)
			}
			cfg, err := config.Load(path)
			if err != nil {
				t.Fatal(err)
			}
			s, err := New(cfg)
			if err != nil {
				t.Fatal(err)
			}
			defer s.Close()
			if s.signature != tc.want {
				t.Fatalf("got signature %s, want %s", s.signature, tc.want)
			}
		})
	}
}

func TestStartupPing(t *testing.T) {
	s, err := New(nil)
	if err != nil {
		t.Fatal(err)
	}
	if err = s.Ping(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err = s.Close(); err != nil {
		t.Fatal(err)
	}
	s, err = New(map[string]any{"redis": map[string]any{"enabled": true, "socket": map[string]any{"path": filepath.Join(t.TempDir(), "missing.sock")}}})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if err = s.Ping(context.Background()); err == nil {
		t.Fatal("expected unavailable Redis to fail startup ping")
	}
}

func TestLZ4NapiFixture(t *testing.T) {
	block, _ := hex.DecodeString("1800000068616263646566060060616263646566")
	got, err := decompress(base64.StdEncoding.EncodeToString(block))
	if err != nil || string(got) != "abcdefabcdefabcdefabcdef" {
		t.Fatalf("fixture = %q, %v", got, err)
	}
}

func TestDisabled(t *testing.T) {
	h := Wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s := FromContext(r.Context())
		if _, err := s.ETag(r.Context(), "skipSegments", "id", "YouTube"); !errors.Is(err, ErrDisabled) {
			t.Fatal(err)
		}
		w.WriteHeader(202)
	}), nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("GET", "/", nil))
	if rec.Code != 202 {
		t.Fatal(rec.Code)
	}
}

func TestRedisETag(t *testing.T) {
	url := os.Getenv("CACHE_TEST_REDIS_URL")
	if url == "" {
		t.Skip("set CACHE_TEST_REDIS_URL to an isolated Redis database")
	}
	ctx := context.Background()
	for _, compressed := range []bool{false, true} {
		s, err := New(map[string]any{"redis": map[string]any{"enabled": true, "url": url, "useCompression": compressed}, "categoryConfigSignature": "sig"})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { s.Close() })
		if err := s.Ping(ctx); err != nil {
			t.Fatal(err)
		}
		id := "BV-cache-test"
		service := "YouTube"
		prefix := hashVideo(id)[:4]
		key := SegmentsHashKey(prefix, service)
		for _, data := range []string{"", "test"} {
			if err := s.Set(ctx, key, []byte(data), time.Minute); err != nil {
				t.Fatal(err)
			}
			v, err := s.Get(ctx, key)
			if err != nil || string(v) != data {
				t.Fatalf("round trip %q, %v", v, err)
			}
		}
		h := s.Wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(200) }))
		check := func(path, tag string, want int) {
			t.Helper()
			req := httptest.NewRequest("GET", path, nil)
			req.Header.Set("If-None-Match", tag)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != want || want == 304 && (rec.Body.Len() != 0 || rec.Header().Get("ETag") != tag) {
				t.Fatalf("%s %s => %d %s", path, tag, rec.Code, rec.Header().Get("ETag"))
			}
		}
		tag, err := s.ETag(ctx, "skipSegments", id, service)
		if err != nil {
			t.Fatal(err)
		}
		if tag != `"skipSegments;BV-cache-test;YouTube;175401372584012;sig"` {
			t.Fatalf("unexpected ETag %s", tag)
		}
		check("/api/skipSegments", tag, 304)
		for _, path := range []string{"/?page=", "/?pageSize=1", "/api/federation/status", "/api/COMMUNITYSTATS/", "/api/contributionStats", "/api/cidReplacement"} {
			check(path, tag, 200)
		}
		check("/", "W/"+tag, 200)
		for _, k := range []string{s.GroupsKey(id, "1", service), s.GroupsKey(id, "2", service), s.LabelsKey(id, service), s.LabelsHashKey(prefix, service), SegmentsKey(id, service), "reputation.v1.user.cache-test"} {
			if err := s.Set(ctx, k, []byte("test"), time.Minute); err != nil {
				t.Fatal(err)
			}
		}
		for _, kindID := range [][2]string{{"skipSegmentsHash", prefix}, {"videoLabel", id}, {"videoLabelHash", prefix}, {"videoLabelHash", prefix + "a"}} {
			v, err := s.ETag(ctx, kindID[0], kindID[1], service)
			if err != nil {
				t.Fatal(err)
			}
			check("/", v, 304)
		}
		if err := s.InvalidateSegments(ctx, SegmentTarget{VideoID: id, CID: "1"}); err != nil {
			t.Fatal(err)
		}
		if _, err := s.Get(ctx, s.GroupsKey(id, "2", service)); err != nil {
			t.Fatal(err)
		}
		check("/", tag, 200)
		if err := s.InvalidateSegments(ctx, SegmentTarget{VideoID: id, ReputationUserID: "cache-test"}); err != nil {
			t.Fatal(err)
		}
		for _, k := range []string{s.GroupsKey(id, "2", service), "reputation.v1.user.cache-test", key} {
			if _, err := s.Get(ctx, k); !errors.Is(err, redis.Nil) {
				t.Fatalf("%s still present: %v", k, err)
			}
		}
	}
}
