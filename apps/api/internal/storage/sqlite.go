package storage

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sync/atomic"

	"github.com/mattn/go-sqlite3"
)

var memoryID atomic.Uint64

func sqliteURI(path string, create, readOnly bool) (string, error) {
	q := url.Values{"_busy_timeout": {"5000"}}
	if path == ":memory:" {
		if !create {
			return "", fmt.Errorf("opening :memory: requires schema creation")
		}
		q.Set("cache", "shared")
		q.Set("mode", "memory")
		return fmt.Sprintf("file:sponsorblock-%d?%s", memoryID.Add(1), q.Encode()), nil
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	switch {
	case readOnly:
		q.Set("mode", "ro")
		q.Set("_query_only", "on")
	case create:
		if err := os.MkdirAll(filepath.Dir(abs), 0700); err != nil {
			return "", err
		}
		// Create new database files with owner-only permissions.
		f, err := os.OpenFile(abs, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
		if err != nil && !errors.Is(err, os.ErrExist) {
			return "", err
		}
		if f != nil {
			if err := f.Close(); err != nil {
				return "", err
			}
		}
		fallthrough
	default:
		q.Set("mode", "rw")
	}
	if !readOnly {
		q.Set("_txlock", "immediate")
	}
	u := url.URL{Scheme: "file", Path: abs, RawQuery: q.Encode()}
	return u.String(), nil
}

type sqliteConnector struct {
	dsn string
	drv *sqlite3.SQLiteDriver
}

func (c sqliteConnector) Driver() driver.Driver { return c.drv }
func (c sqliteConnector) Connect(ctx context.Context) (driver.Conn, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return c.drv.Open(c.dsn)
}

func sqlitePool(dsn, attached string, production bool) *sql.DB {
	drv := &sqlite3.SQLiteDriver{ConnectHook: func(conn *sqlite3.SQLiteConn) error {
		if err := conn.RegisterFunc("sha256", func(s string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(s))) }, true); err != nil {
			return err
		}
		if err := conn.RegisterFunc("regexp", regexp.MatchString, true); err != nil {
			return err
		}
		if attached != "" {
			if _, err := conn.Exec("ATTACH DATABASE ? AS privateDB", []driver.Value{attached}); err != nil {
				return err
			}
		}
		if production {
			if _, err := conn.Exec("PRAGMA main.journal_mode=WAL; PRAGMA wal_autocheckpoint=1", nil); err != nil {
				return err
			}
		}
		_, err := conn.Exec("PRAGMA mmap_size=500000000", nil)
		return err
	}}
	db := sql.OpenDB(sqliteConnector{dsn, drv})
	db.SetMaxOpenConns(1)
	return db
}

func openSQLite(ctx context.Context, config map[string]any, folder string, schemas []schema, create, readOnly bool) (*sql.DB, *sql.DB, error) {
	paths := []string{text(config, "db", "databases/sponsorTimes.db"), text(config, "privateDB", "databases/private.db")}
	var uris [2]string
	for i, path := range paths {
		u, err := sqliteURI(path, create, readOnly)
		if err != nil {
			return nil, nil, err
		}
		uris[i] = u
	}
	if paths[0] != ":memory:" && paths[1] != ":memory:" {
		a, err := os.Stat(paths[0])
		if err != nil {
			return nil, nil, err
		}
		b, err := os.Stat(paths[1])
		if err != nil {
			return nil, nil, err
		}
		if os.SameFile(a, b) {
			return nil, nil, fmt.Errorf("public and private SQLite databases must be distinct files")
		}
	}
	public := sqlitePool(uris[0], "", false)
	defer public.Close()
	private := sqlitePool(uris[1], "", false)
	for i, db := range []*sql.DB{public, private} {
		if err := initSQLite(ctx, db, schemas[i], folder, create, readOnly); err != nil {
			private.Close()
			return nil, nil, fmt.Errorf("%s: %w", schemas[i].name, err)
		}
	}
	attached := sqlitePool(uris[0], uris[1], !readOnly && config["mode"] == "production")
	if err := attached.PingContext(ctx); err != nil {
		attached.Close()
		private.Close()
		return nil, nil, err
	}
	return attached, private, nil
}

func initSQLite(ctx context.Context, db *sql.DB, s schema, folder string, create, readOnly bool) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var empty bool
	if err = tx.QueryRowContext(ctx, `SELECT NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name NOT GLOB 'sqlite_*')`).Scan(&empty); err != nil {
		return err
	}
	if empty && !create {
		return fmt.Errorf("missing schema and creation is disabled")
	}
	if err = migrate(ctx, tx, s, folder, empty, false, readOnly); err != nil {
		return err
	}
	// The upstream index script uses PostgreSQL operator classes. SQLite's
	// default LIKE operator needs NOCASE collation to seek a hash prefix.
	if s.name == "public" && !readOnly {
		_, err = tx.ExecContext(ctx, `
			CREATE INDEX IF NOT EXISTS sponsorTimes_hash_lookup ON sponsorTimes(service, hashedVideoID COLLATE NOCASE);
			CREATE INDEX IF NOT EXISTS sponsorTimes_user_lookup ON sponsorTimes(userID);
			CREATE INDEX IF NOT EXISTS portVideo_user_time ON portVideo(userID, timeSubmitted DESC);
			CREATE INDEX IF NOT EXISTS sponsorTimes_video_lookup ON sponsorTimes(videoID, category);
			CREATE INDEX IF NOT EXISTS lockCategories_video_lookup ON lockCategories(videoID, service, category);`)
		if err != nil {
			return fmt.Errorf("initialize SQLite lookup indexes: %w", err)
		}
	}
	if s.name == "private" && !readOnly {
		_, err = tx.ExecContext(ctx, `CREATE INDEX IF NOT EXISTS votes_account ON votes(normalUserID);
			CREATE INDEX IF NOT EXISTS categoryVotes_user_time ON categoryVotes(userID, timeSubmitted DESC);
			CREATE INDEX IF NOT EXISTS portVotes_user_time ON portVideoVotes(userID, timeSubmitted DESC);`)
		if err != nil {
			return fmt.Errorf("initialize SQLite account indexes: %w", err)
		}
	}
	return tx.Commit()
}
