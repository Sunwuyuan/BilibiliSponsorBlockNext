package submission

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"time"

	"github.com/redis/go-redis/v9"
)

func lock(ctx context.Context, shared *redis.Client, key string) (func(), bool) {
	noop := func() {}
	if shared == nil {
		return noop, true
	}
	var token [16]byte
	rand.Read(token[:])
	value := hex.EncodeToString(token[:])
	held, err := shared.SetNX(ctx, key, value, 20*time.Second).Result()
	if err != nil {
		return noop, true
	}
	if !held {
		return noop, false
	}
	return func() {
		shared.Eval(context.WithoutCancel(ctx), `if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) else return 0 end`, []string{key}, value)
	}, true
}
