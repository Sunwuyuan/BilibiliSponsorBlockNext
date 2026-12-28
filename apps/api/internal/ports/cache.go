package ports

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"log"
	"time"

	shared "bsb/goapi/internal/cache"
	"bsb/goapi/internal/status/metrics"
)

type cache struct {
	edge *purgeQueue
}

func newCache(cfg map[string]any) cache {
	return cache{edge: newPurgeQueue(cfg)}
}
func (c cache) lock(ctx context.Context, key string, ttl time.Duration) (func(), bool) {
	noop := func() {}
	client := metrics.RedisClient(ctx)
	if client == nil {
		return noop, true
	}
	var bytes [16]byte
	rand.Read(bytes[:])
	token := hex.EncodeToString(bytes[:])
	ok, err := client.SetNX(ctx, key, token, ttl).Result()
	if err != nil {
		return noop, true
	}
	return func() {
		client.Eval(context.WithoutCancel(ctx), `if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) end return 0`, []string{key}, token)
	}, ok
}
func (c cache) invalidate(ctx context.Context, id string, port, segments bool) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	store := shared.FromContext(ctx)
	if segments {
		c.edge.enqueue(id)
		if err := store.InvalidateSegments(ctx, shared.SegmentTarget{VideoID: id}); err != nil {
			log.Printf("port segment invalidation: %v", err)
		}
	}
	if port {
		if err := store.Invalidate(ctx, "port.video.v1.videoID."+id, "port.video.v1."+hash(id, 1)[:3], "updatePortSegment:"+id); err != nil {
			log.Printf("port binding invalidation: %v", err)
		}
	}
}
