package mirror

import (
	"context"
	"crypto/tls"
	"net"
	"strconv"
	"time"

	"bsb/goapi/internal/status/metrics"
	"github.com/redis/go-redis/v9"
)

func redisClient(cfg object) (*redis.Client, error) {
	socket := section(cfg, "socket")
	host := text(socket, "host")
	if host == "" {
		host = "localhost"
	}
	port := integer(socket, "port", 6379)
	if port == 0 {
		port = 6379
	}
	opts := &redis.Options{Addr: net.JoinHostPort(host, strconv.FormatInt(port, 10)), Username: text(cfg, "username"), Password: text(cfg, "password"), DB: int(integer(cfg, "database", 0))}
	if socket["tls"] == true {
		opts.TLSConfig = &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12}
	}
	if raw := text(cfg, "url"); raw != "" {
		var err error
		opts, err = redis.ParseURL(raw)
		if err != nil {
			return nil, err
		}
	}
	if path := text(socket, "path"); path != "" {
		opts.Network = "unix"
		opts.Addr = path
	}
	opts.MaxRetries = -1
	opts.DialTimeout = time.Second
	opts.ContextTimeoutEnabled = true
	return metrics.ObserveRedis(redis.NewClient(opts)), nil
}

// Standalone handlers own their fallback client. Middleware retains ownership
// of any client it lends through the request context.
func requestRedis(ctx context.Context, cfg object) (*redis.Client, func(), error) {
	if client := metrics.RedisClient(ctx); client != nil {
		return client, func() {}, nil
	}
	client, err := redisClient(cfg)
	if err != nil {
		return nil, nil, err
	}
	return client, func() { client.Close() }, nil
}
