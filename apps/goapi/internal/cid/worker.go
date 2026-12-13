package cid

import (
	"context"
	"crypto/tls"
	"errors"
	"net"
	"net/http"
	"strconv"
	"sync"
	"time"

	"bsb/goapi/internal/status/metrics"
	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"
)

type reportError struct {
	status int
	reason string
}

func (e reportError) Error() string { return e.reason }
func text(v any) string             { s, _ := v.(string); return s }
func integer(v any, fallback int) int {
	switch n := v.(type) {
	case int:
		return n
	case float64:
		return int(n)
	default:
		return fallback
	}
}
func reportRedis(cfg map[string]any) (*redis.Client, error) {
	c, _ := cfg["redis"].(map[string]any)
	if c["enabled"] != true {
		return nil, reportError{503, "redis_unavailable"}
	}
	sock, _ := c["socket"].(map[string]any)
	host := text(sock["host"])
	if host == "" {
		host = "localhost"
	}
	port := integer(sock["port"], 6379)
	if port == 0 {
		port = 6379
	}
	opts := &redis.Options{Addr: net.JoinHostPort(host, strconv.Itoa(port)), Username: text(c["username"]), Password: text(c["password"]), DB: integer(c["database"], 0)}
	if sock["tls"] == true {
		opts.TLSConfig = &tls.Config{MinVersion: tls.VersionTLS12, ServerName: host}
	}
	if raw := text(c["url"]); raw != "" {
		var err error
		opts, err = redis.ParseURL(raw)
		if err != nil {
			return nil, reportError{503, "redis_unavailable"}
		}
	}
	if path := text(sock["path"]); path != "" {
		opts.Network = "unix"
		opts.Addr = path
	}
	opts.MaxRetries = -1
	opts.ContextTimeoutEnabled = true
	opts.DialTimeout = 3 * time.Second
	return metrics.ObserveRedis(redis.NewClient(opts)), nil
}

const workerKey = "cidMigration.worker.v1"

type worker struct {
	db    *redis.Client
	token string
}

func acquire(ctx context.Context, db *redis.Client) (worker, error) {
	w := worker{db, uuid.NewString()}
	ok, err := db.SetNX(ctx, workerKey, w.token, 90*time.Second).Result()
	if err != nil {
		return w, reportError{503, "redis_unavailable"}
	}
	if !ok {
		return w, reportError{429, "verification_busy"}
	}
	return w, nil
}
func (w worker) owned(ctx context.Context) error {
	if ctx.Err() != nil {
		return reportError{503, "verification_expired"}
	}
	token, err := w.db.Get(ctx, workerKey).Result()
	if errors.Is(err, redis.Nil) || err == nil && w.token != token {
		return reportError{503, "verification_expired"}
	}
	if err != nil {
		return reportError{503, "redis_unavailable"}
	}
	return nil
}
func (w worker) release() {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = w.db.Eval(ctx, `if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) else return 0 end`, []string{workerKey}, w.token).Err()
}

const cooldownKey = "cidMigration.bilibili.cooldown.v1"

type reportBudget struct {
	mu                 sync.Mutex
	db                 *redis.Client
	received, reserved int
}
type budgetKey struct{}

func pace(ctx context.Context, kind string) error {
	b, _ := ctx.Value(budgetKey{}).(*reportBudget)
	if b == nil || b.db == nil {
		return errors.New("bilibili_rate_limit_unavailable")
	}
	delay := 500
	if kind == "api" {
		delay = 8000
	}
	for {
		wait, err := b.db.Eval(ctx, `local ttl = redis.call('PTTL',KEYS[1]); if ttl == -1 then return -600000 end; if ttl > 0 then return -ttl end; if redis.call('SET',KEYS[2],'1','NX','PX',ARGV[1]) then return 0 end; return math.max(1,redis.call('PTTL',KEYS[2]))`, []string{cooldownKey, "cidMigration.bilibili." + kind + ".v1"}, delay).Int64()
		if err != nil {
			return errors.New("bilibili_rate_limit_unavailable")
		}
		if wait < 0 {
			return errors.New("bilibili_rate_limited")
		}
		if wait == 0 {
			return nil
		}
		if err := sleep(ctx, time.Duration(wait)*time.Millisecond); err != nil {
			return err
		}
	}
}
func sleep(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}
func bilibiliCooldown(ctx context.Context, retryAfter string) error {
	b, _ := ctx.Value(budgetKey{}).(*reportBudget)
	if b == nil || b.db == nil {
		return errors.New("bilibili_rate_limit_unavailable")
	}
	ms := int64(600000)
	if n, err := strconv.ParseFloat(retryAfter, 64); err == nil && n > 600 && n < 9e12 {
		ms = int64(n * 1000)
	} else if t, err := http.ParseTime(retryAfter); err == nil && time.Until(t).Milliseconds() > ms {
		ms = time.Until(t).Milliseconds()
	}
	if err := b.db.Eval(ctx, `local ttl=redis.call('PTTL',KEYS[1]); if ttl ~= -1 and ttl < tonumber(ARGV[1]) then redis.call('SET',KEYS[1],'1','PX',ARGV[1]) end; return 1`, []string{cooldownKey}, ms).Err(); err != nil {
		return errors.New("bilibili_rate_limit_unavailable")
	}
	return nil
}
