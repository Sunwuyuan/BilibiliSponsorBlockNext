package storage

import (
	"context"
	"database/sql"
	"errors"
	"testing"
)

func TestContextReaders(t *testing.T) {
	ctx := t.Context()
	public, private := opened(t, map[string]any{"db": ":memory:", "privateDB": ":memory:", "schemaFolder": fixtures}, false)
	r, err := OpenReaders(ctx, nil, public, private, false)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	attached := WithReaders(ctx, r)
	if FromContext(ctx) != nil || FromContext(nil) != nil || FromContext(attached) != r {
		t.Fatal("unexpected context readers")
	}
	for _, test := range []struct {
		read             func(context.Context, *sql.DB, func(context.Context, ReadQueries) (string, error)) (string, error)
		primary          *sql.DB
		direct, attached string
	}{
		{ReadPublic[string], private, "17", "45"},
		{ReadPrivate[string], public, "45", "17"},
	} {
		query := scalar("SELECT value FROM config WHERE key='version'")
		for _, bare := range []context.Context{nil, ctx} {
			v, err := test.read(bare, test.primary, query)
			if v != test.direct || err != nil {
				t.Fatalf("direct read: %q %v", v, err)
			}
		}
		v, err := test.read(attached, test.primary, query)
		if v != test.attached || err != nil {
			t.Fatalf("attached read: %q %v", v, err)
		}
		canceled, cancel := context.WithCancel(attached)
		cancel()
		if _, err := test.read(canceled, test.primary, query); !errors.Is(err, context.Canceled) {
			t.Fatalf("lost request cancellation: %v", err)
		}
	}
}
