package cache

import (
	"bytes"
	"context"
	"crypto/sha1"
	"encoding/hex"
	"errors"
	"math/rand/v2"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

// Redis implements redis.sha1hex. Matching the wire value on the primary prevents
// a lagging replica from supplying revoked or outdated data after invalidation.
const currentTTL = `local v=redis.call('GET',KEYS[1]); if not v or redis.sha1hex(v)~=ARGV[1] then return -2 end; return redis.call('PTTL',KEYS[1])`

func digest(value []byte) string { h := sha1.Sum(value); return hex.EncodeToString(h[:]) }
func (s *Store) physicalKey(key string) string {
	if s.compressed && !strings.HasPrefix(key, "vip.temp.") {
		return key + ".c"
	}
	return key
}
func (s *Store) decode(key string, value []byte) ([]byte, error) {
	if s.physicalKey(key) != key {
		return decompress(string(value))
	}
	return value, nil
}
func (s *Store) primaryValue(ctx context.Context, key string) ([]byte, error) {
	if s == nil || s.client == nil {
		return nil, ErrDisabled
	}
	raw, err := s.client.Get(ctx, s.physicalKey(key)).Bytes()
	if err != nil {
		return nil, err
	}
	return s.decode(key, raw)
}

func (s *Store) read(ctx context.Context, key string) ([]byte, error) {
	eligible := localKey(key)
	m := s.memory
	if !eligible {
		m.record(false, false)
		return s.primaryValue(ctx, key)
	}
	physical := s.physicalKey(key)
	var generation uint64
	if s.tracker != nil {
		s.startWatch.Do(func() { go s.watch() })
		v, g, hit := m.lookup(key)
		generation = g
		// Dragonfly publishers only broadcast explicit deletions. Legacy SET and expiry
		// can occur without a message, so validate those hits against the primary.
		if hit && s.dragonfly {
			ttl, err := s.client.EvalRO(ctx, currentTTL, []string{physical}, v.digest).Int64()
			hit = err == nil && ttl != -2
			if !hit {
				m.invalidate([]string{key}, false)
			}
		}
		m.record(hit, true)
		if hit {
			return bytes.Clone(v.data), nil
		}
	} else {
		m.record(false, true)
	}
	started := time.Now()
	raw, ttl, err := s.readWire(ctx, physical, s.tracker != nil)
	if err != nil {
		return nil, err
	}
	data, err := s.decode(key, raw)
	if err != nil {
		return nil, err
	}
	if s.tracker != nil {
		maxTTL := 5 * time.Minute
		if ttl >= 0 {
			maxTTL = min(ttl, maxTTL)
		}
		if ttl != -2*time.Nanosecond {
			v := memoryEntry{key: key, data: data, expires: started.Add(maxTTL)}
			if s.dragonfly {
				v.digest = digest(raw)
			}
			m.put(v, generation)
		}
	}
	return data, nil
}

func (s *Store) readWire(ctx context.Context, key string, needTTL bool) ([]byte, time.Duration, error) {
	if s.replica != nil && s.weight > 0 && time.Now().UnixMilli() >= s.replicaBackoff.Load() && rand.Float64() < s.weight/(1+s.weight) {
		raw, err := s.replica.Get(ctx, key).Bytes()
		if err == nil {
			ms, err := s.client.EvalRO(ctx, currentTTL, []string{key}, digest(raw)).Int64()
			if err == nil && ms != -2 {
				if ms < 0 {
					return raw, -1, nil
				}
				return raw, time.Duration(ms) * time.Millisecond, nil
			}
		} else if !errors.Is(err, redis.Nil) && ctx.Err() == nil {
			s.replicaBackoff.Store(time.Now().Add(30 * time.Second).UnixMilli())
		}
	}
	if !needTTL {
		raw, err := s.client.Get(ctx, key).Bytes()
		return raw, 0, err
	}
	p := s.client.Pipeline()
	get := p.Get(ctx, key)
	ttl := p.PTTL(ctx, key)
	if _, err := p.Exec(ctx); err != nil {
		return nil, 0, err
	}
	raw, err := get.Bytes()
	return raw, ttl.Val(), err
}
