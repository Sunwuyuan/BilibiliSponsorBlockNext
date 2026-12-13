package storage

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"math"
	"math/rand/v2"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"bsb/goapi/internal/status/metrics"
)

// Readers owns the optional replica pools. The caller retains both primary pools.
type Readers struct{ Public, Private *Reader }

// Serialize registration with the ownership check on close when readers sharing
// a primary are replaced. No database operations run under this lock.
var replicaMetricsMu sync.Mutex

type Reader struct {
	primary, replica             *sql.DB
	postgres                     bool
	policy                       readPolicy
	active                       atomic.Int64
	primaryFailed, replicaFailed atomic.Int64
}

type readPolicy struct {
	weight                                           float64
	primaryTries, replicaTries, stopRetry, maxActive int64
	readTimeout, timeout                             time.Duration
	fallback                                         bool
}

// ReadOptions controls routing for one replayable read. ForceReplica requires UseReplica
// and still observes the configured cooldown following a replica failure.
type ReadOptions struct{ UseReplica, ForceReplica bool }

type ReadQueries interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func number(settings map[string]any, key string, fallback float64) float64 {
	v, err := strconv.ParseFloat(fmt.Sprint(settings[key]), 64)
	if err != nil || math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
		return fallback
	}
	return v
}

// OpenReaders attaches optional read routing to pools already initialized by Open.
// Enabled replicas must already contain compatible public and private schemas.
func OpenReaders(ctx context.Context, config map[string]any, public, private *sql.DB, postgres bool) (*Readers, error) {
	r := &Readers{Public: &Reader{primary: public, postgres: postgres}, Private: &Reader{primary: private, postgres: postgres}}
	if !postgres {
		return r, nil
	}
	pg, _ := config["postgres"].(map[string]any)
	replica, ok := config["postgresReadOnly"].(map[string]any)
	if !ok && config["postgresReadOnly"] != nil {
		return nil, fmt.Errorf("postgresReadOnly must be an object")
	}
	enabled, err := flag(replica, "enabled", false)
	if err != nil {
		return nil, err
	}
	fallback, err := flag(replica, "fallbackOnFail", true)
	if err != nil {
		return nil, err
	}
	policy := readPolicy{
		weight:       number(replica, "weight", 1),
		primaryTries: int64(number(pg, "maxTries", 3)),
		replicaTries: int64(number(replica, "maxTries", 3)),
		stopRetry:    int64(number(replica, "stopRetryThreshold", 800)),
		maxActive:    int64(number(pg, "maxActiveRequests", 0)),
		readTimeout:  time.Duration(number(replica, "readTimeout", 250)) * time.Millisecond,
		timeout:      time.Duration(number(pg, "timeout", 60000)) * time.Millisecond,
		fallback:     fallback,
	}
	r.Public.policy = policy
	r.Private.policy = policy
	if !enabled {
		return r, nil
	}
	if err := validatePGConnection(replica); err != nil {
		return nil, fmt.Errorf("postgresReadOnly: %w", err)
	}
	for _, entry := range []struct {
		reader  *Reader
		schema  string
		version int
	}{{r.Public, "public", publicVersion}, {r.Private, "private", privateVersion}} {
		dsn := pgDSN(replica, text(replica, "db", "sponsorTimes"), entry.schema, true)
		pool, err := pgPool(replica, dsn, replica["max"])
		if err != nil {
			r.Close()
			return nil, err
		}
		entry.reader.replica = pool
		var version int
		err = pool.QueryRowContext(ctx, "SELECT value FROM config WHERE key='version'").Scan(&version)
		if err != nil {
			r.Close()
			return nil, fmt.Errorf("postgresReadOnly %s.config: %w", entry.schema, err)
		}
		if version != entry.version {
			r.Close()
			return nil, fmt.Errorf("postgresReadOnly %s schema version %d, expected %d", entry.schema, version, entry.version)
		}
	}
	replicaMetricsMu.Lock()
	metrics.IncludeReplica(r.Public.primary, r.Public.replica)
	metrics.IncludeReplica(r.Private.primary, r.Private.replica)
	replicaMetricsMu.Unlock()
	return r, nil
}

func (r *Readers) Close() error {
	replicaMetricsMu.Lock()
	for _, reader := range []*Reader{r.Public, r.Private} {
		if reader.replica != nil && metrics.Replica(reader.primary) == reader.replica {
			metrics.IncludeReplica(reader.primary, nil)
		}
	}
	replicaMetricsMu.Unlock()
	var errs []error
	for _, reader := range []*Reader{r.Public, r.Private} {
		if reader.replica != nil {
			errs = append(errs, reader.replica.Close())
		}
	}
	return errors.Join(errs...)
}

func (r *Reader) useReplica(opts ReadOptions) bool {
	if !opts.UseReplica || r.replica == nil {
		return false
	}
	if r.policy.fallback {
		cutoff := time.Now().Add(-30 * time.Second).UnixNano()
		if r.replicaFailed.Load() > cutoff {
			return false
		}
		if r.primaryFailed.Load() > cutoff {
			return true
		}
	}
	return opts.ForceReplica || rand.Float64() < r.policy.weight/(1+r.policy.weight)
}

// Read executes a replayable read. A slow attempt can overlap its retry. Each
// invocation must use local result storage, consume and close its rows, and
// honor its context. The first successful result cancels outstanding attempts.
// PostgreSQL executes every attempt in a read-only transaction, including fallback.
func Read[T any](ctx context.Context, r *Reader, opts ReadOptions, work func(context.Context, ReadQueries) (T, error)) (T, error) {
	if !r.postgres {
		return work(ctx, r.primary)
	}
	var zero T
	active := r.active.Add(1)
	defer r.active.Add(-1)
	if r.policy.maxActive > 0 && active > r.policy.maxActive {
		return zero, fmt.Errorf("too many active PostgreSQL reads")
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	type result struct {
		value      T
		err        error
		replica    bool
		panicValue any
	}
	results := make(chan result)
	for attempt := int64(1); ; attempt++ {
		useReplica := r.useReplica(opts)
		pool, tries := r.primary, r.policy.primaryTries
		if useReplica {
			pool, tries = r.replica, r.policy.replicaTries
		}
		go func() {
			out := result{replica: useReplica}
			defer func() {
				out.panicValue = recover()
				select {
				case results <- out:
				case <-ctx.Done():
				}
			}()
			out.value, out.err = runRead(ctx, pool, work)
		}()
		timeout := r.policy.timeout
		if r.replica != nil && opts.UseReplica && tries-attempt > 1 {
			timeout = r.policy.readTimeout
		}
		var expired <-chan time.Time
		var timer *time.Timer
		if timeout > 0 {
			timer = time.NewTimer(timeout)
			expired = timer.C
		}
		var out result
		select {
		case out = <-results:
		case <-expired:
			out = result{err: context.DeadlineExceeded, replica: useReplica}
		case <-ctx.Done():
			out.err = ctx.Err()
		}
		if timer != nil {
			timer.Stop()
		}
		if out.panicValue != nil {
			panic(out.panicValue)
		}
		if ctx.Err() != nil {
			return zero, ctx.Err()
		}
		if out.err == nil || errors.Is(out.err, sql.ErrNoRows) {
			return out.value, out.err
		}
		if out.replica {
			tries = r.policy.replicaTries
			r.replicaFailed.Store(time.Now().UnixNano())
			if tries-attempt <= 1 {
				opts.UseReplica = false
			}
		} else {
			tries = r.policy.primaryTries
			r.primaryFailed.Store(time.Now().UnixNano())
			opts.ForceReplica = true
		}
		if attempt >= tries || r.active.Load()-1 >= r.policy.stopRetry {
			return zero, out.err
		}
	}
}

func runRead[T any](ctx context.Context, pool *sql.DB, work func(context.Context, ReadQueries) (T, error)) (T, error) {
	var zero T
	tx, err := pool.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return zero, err
	}
	defer tx.Rollback()
	v, err := work(ctx, tx)
	if err != nil {
		return zero, err
	}
	return v, tx.Commit()
}
