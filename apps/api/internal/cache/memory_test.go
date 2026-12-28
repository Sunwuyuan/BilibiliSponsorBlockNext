package cache

import (
	"context"
	"errors"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"bsb/goapi/internal/status/metrics"
	"github.com/redis/go-redis/v9"
)

func until(t *testing.T, condition func() bool) {
	t.Helper()
	end := time.Now().Add(6 * time.Second)
	for !condition() {
		if time.Now().After(end) {
			t.Fatal("timed out waiting for Redis tracking state")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestMemorySnapshot(t *testing.T) {
	if got := (*Store)(nil).MemoryStats(); got != (metrics.MemoryStats{}) {
		t.Fatal(got)
	}
	s := &Store{}
	s.setupMemory(5, redis.Options{Addr: "127.0.0.1:1"})
	defer s.tracker.Close()
	defer s.cancelWatch()
	m := s.memory
	if stats := s.MemoryStats(); stats.Capacity != 5 || stats.Size != 0 {
		t.Fatal(stats)
	}
	m.reset(true)
	_, gen, _ := m.lookup("a")
	m.put(memoryEntry{key: "a", data: []byte("🚀x"), expires: time.Now().Add(time.Minute)}, gen)
	if stats := s.MemoryStats(); stats.Size != 3 || stats.Length != 1 {
		t.Fatal(stats)
	}
	m.put(memoryEntry{key: "b", data: []byte("abcd"), expires: time.Now().Add(time.Minute)}, gen)
	if _, _, ok := m.lookup("a"); ok {
		t.Fatal("LRU did not evict a")
	}
	m.invalidate([]string{"b"}, true)
	m.put(memoryEntry{key: "b", data: []byte("old"), expires: time.Now().Add(time.Minute)}, gen)
	var wg sync.WaitGroup
	for range 8 {
		wg.Go(func() {
			for range 200 {
				m.record(true, true)
				m.record(false, true)
				m.record(false, false)
				_ = s.MemoryStats()
			}
		})
	}
	wg.Wait()
	st := s.MemoryStats()
	if st.Size != 0 || st.Hits != 1600 || st.Misses != 1600 || st.UncachedMisses != 1600 || st.LastInvalidation <= 0 || st.LastInvalidationMessage <= 0 {
		t.Fatal(st)
	}
}

func TestLiveTracking(t *testing.T) {
	url := os.Getenv("CACHE_TEST_REDIS_URL")
	if url == "" {
		t.Skip("set CACHE_TEST_REDIS_URL to a private Redis")
	}
	ctx := context.Background()
	for _, dragonfly := range []bool{false, true} {
		endpoint := url
		if other := os.Getenv("CACHE_TEST_DRAGONFLY_URL"); dragonfly && other != "" {
			endpoint = other
		}
		s, err := New(map[string]any{"redis": map[string]any{"enabled": true, "url": endpoint, "clientCacheSize": 1000, "dragonflyMode": dragonfly, "useCompression": true}})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { s.Close() })
		key := "segments.v5.YouTube.live-test"
		if err = s.Set(ctx, key, []byte("old"), time.Minute); err != nil {
			t.Fatal(err)
		}
		until(t, func() bool { _, err := s.Get(ctx, key); return err == nil && s.MemoryStats().Hits > 0 })
		if s.MemoryStats().Size != 3 {
			t.Fatal(s.MemoryStats())
		}
		// A separate legacy writer deletes either via Redis tracking or via Dragonfly's logical-key publication.
		if err = s.client.Del(ctx, key+".c").Err(); err != nil {
			t.Fatal(err)
		}
		if dragonfly {
			if err = s.client.Publish(ctx, invalidationChannel, key).Err(); err != nil {
				t.Fatal(err)
			}
		}
		until(t, func() bool {
			st := s.MemoryStats()
			return st.Length == 0 && st.LastInvalidation > 0 && st.LastInvalidationMessage > 0
		})
		if _, err = s.Get(ctx, key); !errors.Is(err, redis.Nil) {
			t.Fatal(err)
		}
		auth := "vip.temp.cache-test"
		if err := s.client.Set(ctx, auth, "42", time.Minute).Err(); err != nil {
			t.Fatal(err)
		}
		v, err := s.Get(ctx, auth)
		if err != nil || string(v) != "42" {
			t.Fatal(string(v), err)
		}
		s.client.Del(ctx, auth)
		if _, err = s.Get(ctx, auth); !errors.Is(err, redis.Nil) {
			t.Fatal(err)
		}
		if s.MemoryStats().UncachedMisses < 2 {
			t.Fatal(s.MemoryStats())
		}
		if err = s.Close(); err != nil {
			t.Fatal(err)
		}
		if _, err = s.Get(ctx, key); err == nil {
			t.Fatal("closed store returned data")
		}
	}
}

func TestRedisRead(t *testing.T) {
	primary, reader := os.Getenv("CACHE_TEST_REDIS_URL"), os.Getenv("CACHE_TEST_REDIS_READ_URL")
	if primary == "" || reader == "" {
		t.Skip("set both Redis test URLs to separate isolated databases")
	}
	ctx := context.Background()
	s, err := New(map[string]any{"redis": map[string]any{"enabled": true, "url": primary}, "redisRead": map[string]any{"enabled": true, "url": reader, "weight": 1e100}})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	k := "segments.v5.YouTube.test-replica"
	if err = s.client.Set(ctx, k, "current", time.Minute).Err(); err != nil {
		t.Fatal(err)
	}
	if err = s.replica.Set(ctx, k, "stale", time.Minute).Err(); err != nil {
		t.Fatal(err)
	}
	get := func() {
		v, err := s.Get(ctx, k)
		if err != nil || string(v) != "current" {
			t.Fatal(string(v), err)
		}
	}
	get()
	if err = s.replica.Set(ctx, k, "current", time.Minute).Err(); err != nil {
		t.Fatal(err)
	}
	before := s.replica.PoolStats().Hits
	get()
	if s.replica.PoolStats().Hits <= before {
		t.Fatal("did not route to replica")
	}
	s.client.Del(ctx, k)
	if _, err = s.Get(ctx, k); !errors.Is(err, redis.Nil) {
		t.Fatal("stale replica", err)
	}
	ref := s.replica
	if err = s.Close(); err != nil {
		t.Fatal(err)
	}
	if ref.Ping(ctx).Err() == nil {
		t.Fatal("replica still open")
	}
}

func TestRedisReplicaAndReconnect(t *testing.T) {
	primary, replica := os.Getenv("CACHE_TEST_REDIS_URL"), os.Getenv("CACHE_TEST_REPLICA_URL")
	if primary == "" || replica == "" {
		t.Skip("set primary and read-only Redis replica URLs")
	}
	ctx := t.Context()
	s, err := New(map[string]any{"redis": map[string]any{"enabled": true, "url": primary, "clientCacheSize": 1024}, "redisRead": map[string]any{"enabled": true, "url": replica, "weight": 1e100}})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	key := "segments.v5.YouTube.test-synchronization"
	pinned := s.client.Conn()
	defer pinned.Close()
	if err := pinned.Set(ctx, key, "before", time.Minute).Err(); err != nil {
		t.Fatal(err)
	}
	if n, err := pinned.Wait(ctx, 1, 10*time.Second).Result(); err != nil || n < 1 {
		t.Fatalf("replication not ready: %d %v", n, err)
	}
	if info := s.replica.Info(ctx, "replication").Val(); !strings.Contains(info, "role:slave") {
		t.Fatal("expected a read-only replica")
	}
	until(t, func() bool {
		value, err := s.Get(ctx, key)
		return err == nil && string(value) == "before" && s.MemoryStats().Hits > 0
	})
	// Kill only this store's invalidation subscription (look up the exact client ID).
	report, err := s.tracker.ClientList(ctx).Result()
	if err != nil {
		t.Fatal(err)
	}
	var subscription string
	for _, line := range strings.Split(report, "\n") {
		if strings.Contains(line, " sub=1 ") && strings.Contains(line, " flags=") {
			for _, field := range strings.Fields(line) {
				if strings.HasPrefix(field, "id=") {
					if subscription != "" {
						t.Fatal("test requires a dedicated Redis with one subscriber")
					}
					subscription = strings.TrimPrefix(field, "id=")
					break
				}
			}
		}
	}
	if subscription == "" {
		t.Fatal("missing subscriber")
	}
	if err = s.client.Do(ctx, "CLIENT", "KILL", "ID", subscription).Err(); err != nil {
		t.Fatal(err)
	}
	until(t, func() bool { return s.MemoryStats().Length == 0 })
	if err = s.client.Set(ctx, key, "after", time.Minute).Err(); err != nil {
		t.Fatal(err)
	}
	until(t, func() bool {
		value, err := s.Get(ctx, key)
		return err == nil && string(value) == "after" && s.MemoryStats().Length == 1
	})
	if err := s.Set(ctx, key, []byte("short"), 100*time.Millisecond); err != nil {
		t.Fatal(err)
	}
	until(t, func() bool { _, err := s.Get(ctx, key); return errors.Is(err, redis.Nil) })
}
