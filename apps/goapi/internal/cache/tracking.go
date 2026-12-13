package cache

import (
	"container/list"
	"context"
	"errors"
	"net"
	"strings"
	"time"

	"bsb/goapi/internal/status/metrics"
	"github.com/redis/go-redis/v9"
)

const invalidationChannel = "__redis__:invalidate"

func (s *Store) setupMemory(capacity int, opts redis.Options) {
	s.memory = &memoryCache{entries: make(map[string]*list.Element), capacity: capacity}
	s.watchCtx, s.cancelWatch = context.WithCancel(context.Background())
	s.watchDone = make(chan struct{})
	opts.Protocol = 2
	opts.PoolSize = 1
	if !s.dragonfly {
		opts.OnConnect = func(ctx context.Context, c *redis.Conn) error {
			id, err := c.ClientID(ctx).Result()
			if err != nil {
				return err
			}
			args := []any{"CLIENT", "TRACKING", "ON", "BCAST", "REDIRECT", id}
			for _, p := range localPrefixes {
				args = append(args, "PREFIX", p)
			}
			return c.Do(ctx, args...).Err()
		}
	}
	s.tracker = metrics.ObserveRedis(redis.NewClient(&opts))
}

func (s *Store) watch() {
	defer close(s.watchDone)
	ctx := s.watchCtx
	for ctx.Err() == nil {
		s.listen(ctx)
		s.memory.reset(false)
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Second):
		}
	}
}

func (s *Store) listen(ctx context.Context) {
	sub := s.tracker.Subscribe(ctx)
	stop := context.AfterFunc(ctx, func() { _ = sub.Close() })
	defer func() { stop(); _ = sub.Close() }()
	if err := sub.Subscribe(ctx, invalidationChannel); err != nil {
		return
	}
	pendingPing := false
	for ctx.Err() == nil {
		msg, err := sub.ReceiveTimeout(ctx, 2*time.Second)
		if err != nil {
			var timeout net.Error
			if !pendingPing && errors.As(err, &timeout) && timeout.Timeout() && sub.Ping(ctx) == nil {
				pendingPing = true
				continue
			}
			return
		}
		pendingPing = false
		switch v := msg.(type) {
		case *redis.Subscription:
			if v.Kind == "subscribe" && v.Channel == invalidationChannel {
				s.memory.reset(true)
			}
		case *redis.Message:
			keys := v.PayloadSlice
			if v.Payload != "" {
				keys = []string{v.Payload}
			}
			for i, k := range keys {
				if s.compressed {
					keys[i] = strings.TrimSuffix(k, ".c")
				}
			}
			s.memory.invalidate(keys, true)
		}
	}
}
