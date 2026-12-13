// Package storage opens the public and private SponsorBlock databases.
package storage

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

type schema struct {
	name, prefix, base string
	version            int
}

const publicVersion = 45
const privateVersion = 17

func text(config map[string]any, key, fallback string) string {
	if value, ok := config[key].(string); ok && value != "" {
		return value
	}
	return fallback
}

func flag(config map[string]any, key string, fallback bool) (bool, error) {
	v, exists := config[key]
	if !exists {
		return fallback, nil
	}
	b, ok := v.(bool)
	if !ok {
		return false, fmt.Errorf("%s must be a boolean", key)
	}
	return b, nil
}

// Open initializes both databases and transfers ownership of the two pools to the caller.
func Open(ctx context.Context, config map[string]any) (publicDB, privateDB *sql.DB, postgres bool, err error) {
	folder := text(config, "schemaFolder", "databases")
	schemas := []schema{
		{"public", "sponsorTimes", text(config, "dbSchema", filepath.Join(folder, "_sponsorTimes.db.sql")), publicVersion},
		{"private", "private", text(config, "privateDBSchema", filepath.Join(folder, "_private.db.sql")), privateVersion},
	}
	readOnly, err := flag(config, "readOnly", false)
	if err != nil {
		return nil, nil, false, err
	}
	create, err := flag(config, "createDatabaseIfNotExist", true)
	if err != nil {
		return nil, nil, false, err
	}
	create = create && !readOnly
	pg, ok := config["postgres"].(map[string]any)
	if !ok && config["postgres"] != nil {
		return nil, nil, false, fmt.Errorf("postgres must be an object")
	}
	postgres, err = flag(pg, "enabled", false)
	if err != nil {
		return nil, nil, false, err
	}
	if postgres {
		publicDB, privateDB, err = openPostgres(ctx, config, pg, folder, schemas, create, readOnly)
	} else {
		publicDB, privateDB, err = openSQLite(ctx, config, folder, schemas, create, readOnly)
	}
	return
}

var integer = regexp.MustCompile(`(?i)\binteger\b`)
var hash = regexp.MustCompile(`sha256\(([^()]*)\)`)

func script(ctx context.Context, tx *sql.Tx, path string, postgres bool) error {
	b, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	lines := strings.Split(string(b), "\n")
	for i, line := range lines {
		// All bundled scripts use these standalone transaction delimiters. The
		// caller owns a transaction spanning the version check and the upgrade.
		switch strings.ToUpper(strings.TrimSpace(line)) {
		case "BEGIN TRANSACTION;", "COMMIT;":
			lines[i] = ""
		}
		if !postgres && strings.Contains(line, "--!sqlite-ignore") {
			lines[i] = ""
		}
	}
	query := strings.Join(lines, "\n")
	if postgres {
		query = integer.ReplaceAllString(query, "NUMERIC")
		query = hash.ReplaceAllString(query, `encode(digest($1, 'sha256'), 'hex')`)
	}
	_, err = tx.ExecContext(ctx, query)
	if err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	return nil
}

func version(ctx context.Context, tx *sql.Tx) (int, error) {
	var n int
	err := tx.QueryRowContext(ctx, `SELECT value FROM config WHERE key='version'`).Scan(&n)
	return n, err
}

func migrate(ctx context.Context, tx *sql.Tx, s schema, folder string, fresh, postgres, readOnly bool) error {
	if fresh {
		if err := script(ctx, tx, s.base, postgres); err != nil {
			return err
		}
	}
	n, err := version(ctx, tx)
	// The original public baseline predates version tracking.
	if errors.Is(err, sql.ErrNoRows) && s.name == "public" && fresh {
		n, err = 0, nil
	}
	if err != nil {
		return fmt.Errorf("%s.config version: %w", s.name, err)
	}
	if n < 0 || n > s.version || (readOnly && n != s.version) {
		return fmt.Errorf("unsupported %s schema version %d (expected %d)", s.name, n, s.version)
	}
	for next := n + 1; next <= s.version; next++ {
		path := filepath.Join(folder, fmt.Sprintf("_upgrade_%s_%d.sql", s.prefix, next))
		if err := script(ctx, tx, path, postgres); err != nil {
			return err
		}
		actual, err := version(ctx, tx)
		if err != nil {
			return err
		}
		if actual != next {
			return fmt.Errorf("%s set schema version %d, expected %d", path, actual, next)
		}
	}
	return nil
}
