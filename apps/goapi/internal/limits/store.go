package limits

import (
	"context"
	"crypto/tls"
	"io"
	"net"
	"net/http"
	"strconv"
	"sync"
	"time"

	"bsb/goapi/internal/status/metrics"
	"github.com/redis/go-redis/v9"
)

type increment func(context.Context, string, time.Duration) (int64, error)

// Each Express MemoryStore belongs to a single limiter, even when Redis prefixes match.
func memoryCounter() increment {
	type entry struct {
		hits    int64
		expires time.Time
	}
	var mu sync.Mutex
	entries := map[string]entry{}
	var nextCleanup time.Time
	return func(_ context.Context, key string, window time.Duration) (int64, error) {
		mu.Lock()
		defer mu.Unlock()
		now := time.Now()
		if !now.Before(nextCleanup) {
			for k, v := range entries {
				if !now.Before(v.expires) {
					delete(entries, k)
				}
			}
			nextCleanup = now.Add(window)
		}
		v := entries[key]
		if !now.Before(v.expires) {
			v = entry{expires: now.Add(window)}
		}
		v.hits++
		entries[key] = v
		return v.hits, nil
	}
}

// rate-limit-redis starts the window on the first hit, and repairs keys without a TTL.
var incrementScript = redis.NewScript(`
if redis.call('PTTL', KEYS[1]) <= 0 then
  redis.call('SET', KEYS[1], 1, 'PX', ARGV[1])
  return 1
end
return redis.call('INCR', KEYS[1])`)

type redisCounter struct {
	options  *redis.Options
	err      error
	init     sync.Once
	fallback *redis.Client
}

func newRedisCounter(cfg map[string]any) *redisCounter {
	options := &redis.Options{}
	if raw, _ := cfg["url"].(string); raw != "" {
		var err error
		options, err = redis.ParseURL(raw)
		if err != nil {
			return &redisCounter{err: err}
		}
	}
	socket, _ := cfg["socket"].(map[string]any)
	host, _ := socket["host"].(string)
	port := integer(socket["port"], 0)
	if host != "" || port != 0 {
		if host == "" {
			host = "localhost"
		}
		if port == 0 {
			port = 6379
		}
		options.Addr = net.JoinHostPort(host, strconv.Itoa(port))
	}
	if path, _ := socket["path"].(string); path != "" {
		options.Network = "unix"
		options.Addr = path
	}
	if socket["tls"] == true {
		options.TLSConfig = &tls.Config{MinVersion: tls.VersionTLS12}
	}
	if s, _ := cfg["username"].(string); s != "" {
		options.Username = s
	}
	if s, _ := cfg["password"].(string); s != "" {
		options.Password = s
	}
	options.DB = integer(cfg["database"], options.DB)
	options.MaxRetries = -1
	return &redisCounter{options: options}
}

func (s *redisCounter) increment(ctx context.Context, key string, window time.Duration) (int64, error) {
	client := metrics.RedisClient(ctx)
	if client == nil {
		if s.err != nil {
			return 0, s.err
		}
		s.init.Do(func() { s.fallback = metrics.ObserveRedis(redis.NewClient(s.options)) })
		client = s.fallback
		if client == nil {
			return 0, redis.ErrClosed
		}
	}
	return incrementScript.Run(ctx, client, []string{key}, window.Milliseconds()).Int64()
}

func (s *redisCounter) Close() error {
	// Also prevent a late standalone request from creating a pool after shutdown.
	s.init.Do(func() {})
	if s.fallback != nil {
		return s.fallback.Close()
	}
	return nil
}

type closableHandler struct {
	http.Handler
	io.Closer
}

func (s *redisCounter) handler(h http.Handler) http.Handler {
	if s == nil {
		return h
	}
	return closableHandler{h, s}
}
