package cache

import (
	"bsb/goapi/internal/status/metrics"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pierrec/lz4/v4"
	"github.com/redis/go-redis/v9"
)

var ErrDisabled = errors.New("Redis cache disabled")

type Store struct {
	client                *redis.Client
	replica, tracker      *redis.Client
	weight                float64
	replicaBackoff        atomic.Int64
	memory                *memoryCache
	startWatch            sync.Once
	watchCtx              context.Context
	cancelWatch           context.CancelFunc
	watchDone             chan struct{}
	closeOnce             sync.Once
	closeErr              error
	compressed, dragonfly bool
	signature             string
}

type contextKey struct{}

var disabled = &Store{}

// FromContext returns the store installed by Wrap. An absent store behaves as disabled.
func FromContext(ctx context.Context) *Store {
	if s, ok := ctx.Value(contextKey{}).(*Store); ok && s != nil {
		return s
	}
	return disabled
}

type redisConfig struct {
	Enabled, UseCompression, DragonflyMode bool
	URL, Username, Password                string
	Database, GetTimeout                   int
	ClientCacheSize                        int
	Weight                                 float64
	Socket                                 struct {
		Host, Path string
		Port       int
		TLS        bool
	}
}

func decodeConfig(value any) (redisConfig, error) {
	cfg := redisConfig{Weight: 1}
	raw, err := json.Marshal(value)
	if err != nil {
		return cfg, err
	}
	err = json.Unmarshal(raw, &cfg)
	return cfg, err
}

func (cfg redisConfig) options() (*redis.Options, error) {
	if cfg.Socket.Host == "" {
		cfg.Socket.Host = "localhost"
	}
	if cfg.Socket.Port == 0 {
		cfg.Socket.Port = 6379
	}
	opts := &redis.Options{Addr: net.JoinHostPort(cfg.Socket.Host, strconv.Itoa(cfg.Socket.Port)), DB: cfg.Database, Username: cfg.Username, Password: cfg.Password}
	if cfg.Socket.TLS {
		opts.TLSConfig = &tls.Config{MinVersion: tls.VersionTLS12, ServerName: cfg.Socket.Host}
	}
	if cfg.URL != "" {
		var err error
		opts, err = redis.ParseURL(cfg.URL)
		if err != nil {
			return nil, err
		}
	}
	if cfg.Socket.Path != "" {
		opts.Network = "unix"
		opts.Addr = cfg.Socket.Path
	}
	opts.MaxRetries = -1
	opts.ContextTimeoutEnabled = true
	if cfg.GetTimeout > 0 {
		opts.ReadTimeout = time.Duration(cfg.GetTimeout) * time.Millisecond
		opts.DialTimeout = opts.ReadTimeout
	}
	return opts, nil
}

func New(config map[string]any) (*Store, error) {
	cfg, err := decodeConfig(config["redis"])
	if err != nil {
		return nil, err
	}
	s := &Store{signature: categorySignature(config), compressed: cfg.UseCompression, dragonfly: cfg.DragonflyMode}
	if !cfg.Enabled {
		return s, nil
	}
	opts, err := cfg.options()
	if err != nil {
		return nil, err
	}
	rc, err := decodeConfig(config["redisRead"])
	if err != nil {
		return nil, err
	}
	if rc.Enabled {
		ro, err := rc.options()
		if err != nil {
			return nil, err
		}
		s.replica = metrics.ObserveRedis(redis.NewClient(ro))
		s.weight = rc.Weight
	}
	if cfg.ClientCacheSize > 0 {
		s.setupMemory(cfg.ClientCacheSize, *opts)
	} else {
		s.memory = &memoryCache{} // Count uncached reads even when the LRU is disabled.
	}
	s.client = metrics.ObserveRedis(redis.NewClient(opts))
	return s, nil
}

// Ping checks the configured Redis connection at startup. Disabled caches are ready immediately.
func (s *Store) Ping(ctx context.Context) error {
	if s == nil || s.client == nil {
		return nil
	}
	return s.client.Ping(ctx).Err()
}

func (s *Store) Close() error {
	if s == nil || s.client == nil {
		return nil
	}
	s.closeOnce.Do(func() {
		if s.tracker != nil {
			s.cancelWatch()
			s.startWatch.Do(func() { close(s.watchDone) })
			<-s.watchDone
			s.closeErr = s.tracker.Close()
		}
		if s.replica != nil {
			s.closeErr = errors.Join(s.closeErr, s.replica.Close())
		}
		s.closeErr = errors.Join(s.closeErr, s.client.Close())
	})
	return s.closeErr
}

// Enabled lets callers skip expensive serialization when Redis is disabled.
func (s *Store) Enabled() bool { return s != nil && s.client != nil }

// Get returns redis.Nil on a miss. Compressed entries use lz4-napi's size-prefixed block format.
func (s *Store) Get(ctx context.Context, key string) ([]byte, error) {
	if s == nil || s.client == nil {
		return nil, ErrDisabled
	}
	return s.read(ctx, key)
}

func decompress(value string) ([]byte, error) {
	block, err := base64.StdEncoding.DecodeString(value)
	if err != nil {
		return nil, err
	}
	if len(block) < 5 {
		return nil, errors.New("invalid compressed cache value")
	}
	size := int64(binary.LittleEndian.Uint32(block))
	if size > int64(len(block)-4)*255 || size > 512<<20 {
		return nil, errors.New("invalid compressed cache length")
	}
	data := make([]byte, size)
	n, err := lz4.UncompressBlock(block[4:], data)
	if err != nil {
		return nil, err
	}
	if n != len(data) {
		return nil, errors.New("invalid decompressed cache length")
	}
	return data, nil
}

func (s *Store) Set(ctx context.Context, key string, data []byte, ttl time.Duration) error {
	if s == nil || s.client == nil {
		return ErrDisabled
	}
	var value any = data
	physical := s.physicalKey(key)
	if physical != key {
		block := make([]byte, 4+lz4.CompressBlockBound(len(data)))
		binary.LittleEndian.PutUint32(block, uint32(len(data)))
		n, err := lz4.CompressBlock(data, block[4:], nil)
		if err != nil {
			return err
		}
		if n == 0 {
			return fmt.Errorf("failed to encode %d cache bytes", len(data))
		}
		value = base64.StdEncoding.EncodeToString(block[:4+n])
	}
	defer s.memory.invalidate([]string{key}, false)
	if s.dragonfly && localKey(key) {
		_, err := s.client.TxPipelined(ctx, func(p redis.Pipeliner) error {
			p.Set(ctx, physical, value, ttl)
			p.Publish(ctx, invalidationChannel, key)
			return nil
		})
		return err
	}
	return s.client.Set(ctx, physical, value, ttl).Err()
}
