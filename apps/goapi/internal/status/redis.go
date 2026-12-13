package status

import (
	"context"
	"errors"
	"time"

	"bsb/goapi/internal/cache"
	"bsb/goapi/internal/status/metrics"
	"github.com/redis/go-redis/v9"
)

func redisStats(ctx context.Context) object {
	stats := metrics.RedisSnapshot()
	memory := cache.FromContext(ctx).MemoryStats()
	ratio := func(total int64) any {
		if total == 0 {
			return nil
		}
		return float64(memory.Hits) / float64(total)
	}
	result := object{
		"activeRequests": stats.Active, "writeRequests": stats.Writes,
		"avgReadTime": stats.ReadMS, "avgWriteTime": stats.WriteMS,
		"memoryCacheHits": ratio(memory.Hits + memory.Misses), "memoryCacheTotalHits": ratio(memory.Hits + memory.Misses + memory.UncachedMisses), "memoryCacheLength": memory.Length, "memoryCacheSize": memory.Size,
		"lastInvalidation": memory.LastInvalidation, "lastInvalidationMessage": memory.LastInvalidationMessage,
	}
	if client := metrics.RedisClient(ctx); client != nil {
		pool := client.PoolStats()
		result["pool"] = object{"total": pool.TotalConns, "idle": pool.IdleConns, "waitCount": pool.WaitCount, "waitDurationMs": time.Duration(pool.WaitDurationNs).Milliseconds(), "timeouts": pool.Timeouts}
	}
	return result
}

func redisProbe(ctx context.Context, increment bool) (int64, error) {
	client := metrics.RedisClient(ctx)
	if client == nil {
		return 0, errors.New("Redis client unavailable")
	}
	ctx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	if !increment {
		return 0, client.Ping(ctx).Err()
	}
	var count *redis.IntCmd
	_, err := client.TxPipelined(ctx, func(p redis.Pipeliner) error {
		count = p.Incr(ctx, "statusRequest")
		p.Expire(ctx, "statusRequest", time.Minute)
		return nil
	})
	if err != nil {
		return 0, err
	}
	return count.Result()
}
