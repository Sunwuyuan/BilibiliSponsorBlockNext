package storage

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"maps"
	"os"
	"sync/atomic"
	"testing"
	"time"

	"bsb/goapi/internal/status/metrics"
	"github.com/lib/pq"
)

func scalar(query string) func(context.Context, ReadQueries) (string, error) {
	return func(ctx context.Context, q ReadQueries) (string, error) {
		var v string
		err := q.QueryRowContext(ctx, query).Scan(&v)
		return v, err
	}
}

func TestSQLiteReadersUsePrimary(t *testing.T) {
	ctx := context.Background()
	cfg := map[string]any{"db": ":memory:", "privateDB": ":memory:", "schemaFolder": fixtures}
	p, s := opened(t, cfg, false)
	r, err := OpenReaders(ctx, cfg, p, s, false)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	for reader, want := range map[*Reader]string{r.Public: "45", r.Private: "17"} {
		got, err := Read(ctx, reader, ReadOptions{UseReplica: true}, scalar("SELECT value FROM config WHERE key='version'"))
		if got != want || err != nil {
			t.Fatalf("version %q: %v", got, err)
		}
	}
}

func TestPostgresReadRouting(t *testing.T) {
	port := os.Getenv("GOAPI_TEST_POSTGRES_PORT")
	if port == "" {
		t.Skip("set GOAPI_TEST_POSTGRES_PORT to test with PostgreSQL")
	}
	ctx := context.Background()
	name := fmt.Sprintf("readers_test_%d", time.Now().UnixNano())
	pg := map[string]any{"enabled": true, "db": name, "host": "127.0.0.1", "port": port, "user": "postgres", "password": os.Getenv("GOAPI_TEST_POSTGRES_PASSWORD"), "options": "-c application_name=primary"}
	admin, err := sql.Open("postgres", pgDSN(pg, "postgres", "public", false))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		defer admin.Close()
		if _, err := admin.Exec("DROP DATABASE IF EXISTS " + pq.QuoteIdentifier(name)); err != nil {
			t.Error(err)
		}
	})
	replica := maps.Clone(pg)
	replica["options"] = "-c application_name=replica"
	replica["weight"] = 0
	c := map[string]any{"schemaFolder": fixtures, "postgres": pg, "postgresReadOnly": replica}
	p, s := opened(t, c, true)
	r, err := OpenReaders(ctx, c, p, s, true)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	forced := ReadOptions{UseReplica: true, ForceReplica: true}
	if metrics.Replica(p) != r.Public.replica || metrics.Replica(s) != r.Private.replica {
		t.Fatal("readiness did not receive the corresponding public and private replicas")
	}
	for name, pool := range map[string]*sql.DB{"public primary": p, "private primary": s, "public replica": r.Public.replica, "private replica": r.Private.replica} {
		if got := value(t, pool, "SELECT 1"); got != "1" || metrics.PostgresSnapshot(pool).ReadMS <= 0 {
			t.Fatalf("%s did not record the read", name)
		}
	}
	identify := scalar("SELECT current_setting('application_name') || '/' || current_schema() || '/' || current_setting('transaction_read_only')")
	for _, test := range []struct {
		reader *Reader
		opts   ReadOptions
		want   string
	}{{r.Public, ReadOptions{}, "primary/public/on"}, {r.Private, forced, "replica/private/on"}, {r.Public, forced, "replica/public/on"}, {r.Public, ReadOptions{UseReplica: true}, "primary/public/on"}} {
		got, err := Read(ctx, test.reader, test.opts, identify)
		if err != nil || got != test.want {
			t.Fatalf("got %s, want %s: %v", got, test.want, err)
		}
	}
	var calls atomic.Int64
	attached := WithReaders(ctx, r)
	for _, check := range []struct {
		reader *Reader
		read   func(context.Context, *sql.DB, func(context.Context, ReadQueries) (string, error)) (string, error)
		want   string
	}{
		{r.Public, ReadPublic[string], "replica/public/on"},
		{r.Private, ReadPrivate[string], "replica/private/on"},
	} {
		// Recent primary failure deterministically sends replica-eligible reads to the replica.
		check.reader.primaryFailed.Store(time.Now().UnixNano())
		got, err := check.read(attached, nil, identify)
		check.reader.primaryFailed.Store(0)
		if err != nil || got != check.want {
			t.Fatalf("context routing got %q, want %q: %v", got, check.want, err)
		}
	}
	_, err = Read(ctx, r.Private, forced, func(ctx context.Context, q ReadQueries) (string, error) {
		calls.Add(1)
		return scalar("SELECT value FROM config WHERE false")(ctx, q)
	})
	if !errors.Is(err, sql.ErrNoRows) || calls.Load() != 1 {
		t.Fatalf("missing row replayed: %d %v", calls.Load(), err)
	}
	// A slow replica overlaps a primary retry. The primary result cancels the replica query.
	r.Public.policy.readTimeout = 50 * time.Millisecond
	primaryStarted := make(chan struct{})
	primaryCanceled := make(chan struct{})
	got, err := Read(ctx, r.Public, forced, func(ctx context.Context, q ReadQueries) (string, error) {
		role, err := scalar("SELECT current_setting('application_name')")(ctx, q)
		if err != nil {
			return "", err
		}
		if role == "replica" {
			select {
			case <-primaryStarted:
				return role, nil
			case <-ctx.Done():
				return "", ctx.Err()
			}
		}
		close(primaryStarted)
		<-ctx.Done()
		close(primaryCanceled)
		return "", ctx.Err()
	})
	if err != nil || got != "replica" {
		t.Fatalf("earlier attempt lost: %s %v", got, err)
	}
	select {
	case <-primaryCanceled:
	case <-time.After(3 * time.Second):
		t.Fatal("losing attempt was not canceled")
	}
	r.Public.replicaFailed.Store(0)
	slow := scalar("SELECT current_setting('application_name') FROM pg_sleep(CASE WHEN current_setting('application_name')='replica' THEN 5 ELSE 0 END)")
	start := time.Now()
	got, err = Read(ctx, r.Public, forced, slow)
	if got != "primary" || err != nil || time.Since(start) > 3*time.Second {
		t.Fatalf("slow replica fallback: %s %v", got, err)
	}
	got, err = Read(ctx, r.Public, forced, identify)
	if got != "primary/public/on" || err != nil {
		t.Fatalf("replica cooldown: %s %v", got, err)
	}
	// Force a replica failure in the private schema. Fallback stays private.
	if err := r.Private.replica.Close(); err != nil {
		t.Fatal(err)
	}
	got, err = Read(ctx, r.Private, forced, identify)
	if got != "primary/private/on" || err != nil {
		t.Fatalf("private fallback: %s %v", got, err)
	}
	if _, err = Read(ctx, r.Private, forced, scalar("INSERT INTO config VALUES ('unexpected','1') RETURNING value")); !pgCode(err, "25006") {
		t.Fatalf("fallback write: %v", err)
	}
	replacement, err := OpenReaders(ctx, c, p, s, true)
	if err != nil {
		t.Fatal(err)
	}
	defer replacement.Close()
	if err = r.Close(); err != nil {
		t.Fatal(err)
	}
	if metrics.Replica(p) != replacement.Public.replica || metrics.Replica(s) != replacement.Private.replica {
		t.Fatal("closing old readers detached replacement metrics")
	}
	if err = replacement.Close(); err != nil {
		t.Fatal(err)
	}
	if metrics.Replica(p) != nil || metrics.Replica(s) != nil {
		t.Fatal("closed replica still registered")
	}
	for _, db := range []*sql.DB{p, s} {
		if _, err := db.Exec("INSERT INTO config VALUES('primary-write','1')"); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := s.Exec(`DELETE FROM config WHERE key='version'`); err != nil {
		t.Fatal(err)
	}
	if invalid, err := OpenReaders(ctx, c, p, s, true); err == nil {
		invalid.Close()
		t.Fatal("replica without private schema version accepted")
	}
	if metrics.Replica(p) != nil || metrics.Replica(s) != nil {
		t.Fatal("partial initialization registered a replica")
	}
}
