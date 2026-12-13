package storage

import (
	"context"
	"database/sql"
)

type readersKey struct{}

// WithReaders makes application-owned read routing available to request handlers.
func WithReaders(ctx context.Context, r *Readers) context.Context {
	return context.WithValue(ctx, readersKey{}, r)
}

// FromContext returns nil when the request has no read routing attached.
func FromContext(ctx context.Context) *Readers {
	if ctx == nil {
		return nil
	}
	r, _ := ctx.Value(readersKey{}).(*Readers)
	return r
}

// ReadPublic opts a replayable public query into replica routing. Without attached
// readers it runs directly on primary. The callback contract is the same as Read.
func ReadPublic[T any](ctx context.Context, primary *sql.DB, work func(context.Context, ReadQueries) (T, error)) (T, error) {
	if r := FromContext(ctx); r != nil {
		return Read(ctx, r.Public, ReadOptions{UseReplica: true}, work)
	}
	if ctx == nil {
		ctx = context.Background()
	}
	return work(ctx, primary)
}

// ReadPrivate is the private-schema counterpart of ReadPublic.
func ReadPrivate[T any](ctx context.Context, primary *sql.DB, work func(context.Context, ReadQueries) (T, error)) (T, error) {
	if r := FromContext(ctx); r != nil {
		return Read(ctx, r.Private, ReadOptions{UseReplica: true}, work)
	}
	if ctx == nil {
		ctx = context.Background()
	}
	return work(ctx, primary)
}
