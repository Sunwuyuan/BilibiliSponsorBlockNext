package metrics

import (
	"context"
	"sync/atomic"
	"time"

	"github.com/redis/go-redis/v9"
)

type redisKey struct{}

// WithRedis lends the request the application-owned client. Its owner closes it.
func WithRedis(ctx context.Context, client *redis.Client) context.Context {
	return context.WithValue(ctx, redisKey{}, client)
}
func RedisClient(ctx context.Context) *redis.Client {
	client, _ := ctx.Value(redisKey{}).(*redis.Client)
	return client
}

type redisHook struct {
	active, writes    atomic.Int64
	reads, writeTimes window
}

var redisTraffic redisHook

// ObserveRedis attaches the process-wide counters at construction, before the first command.
func ObserveRedis(client *redis.Client) *redis.Client {
	if client != nil {
		client.AddHook(&redisTraffic)
	}
	return client
}
func (*redisHook) DialHook(next redis.DialHook) redis.DialHook { return next }
func (h *redisHook) start(write bool) func() {
	start := time.Now()
	h.active.Add(1)
	if write {
		h.writes.Add(1)
	}
	return func() {
		h.active.Add(-1)
		if write {
			h.writes.Add(-1)
			h.writeTimes.add(start)
		} else {
			h.reads.add(start)
		}
	}
}
func isWrite(cmd redis.Cmder) bool {
	switch cmd.Name() {
	case "get", "mget", "exists", "ttl", "pttl", "ping", "scan", "hget", "hmget", "hgetall", "strlen", "getrange", "zrange", "smembers", "sismember", "eval_ro", "evalsha_ro", "hello", "client", "info", "auth", "select", "multi", "exec":
		return false
	}
	return true
}
func (h *redisHook) ProcessHook(next redis.ProcessHook) redis.ProcessHook {
	return func(ctx context.Context, cmd redis.Cmder) error {
		done := h.start(isWrite(cmd))
		defer done()
		return next(ctx, cmd)
	}
}
func (h *redisHook) ProcessPipelineHook(next redis.ProcessPipelineHook) redis.ProcessPipelineHook {
	return func(ctx context.Context, cmds []redis.Cmder) error {
		write := false
		for _, cmd := range cmds {
			if isWrite(cmd) {
				write = true
				break
			}
		}
		done := h.start(write)
		defer done()
		return next(ctx, cmds)
	}
}

type RedisStats struct {
	Active, Writes  int64
	ReadMS, WriteMS float64
}

// MemoryStats describes the requesting server's local Redis cache. Invalidation
// times are Unix milliseconds. Size and Capacity use the cache's configured units.
type MemoryStats struct {
	Hits, Misses, UncachedMisses              int64
	Length, Size, Capacity                    int
	LastInvalidation, LastInvalidationMessage int64
}

func RedisSnapshot() RedisStats {
	return RedisStats{redisTraffic.active.Load(), redisTraffic.writes.Load(), redisTraffic.reads.average(), redisTraffic.writeTimes.average()}
}
