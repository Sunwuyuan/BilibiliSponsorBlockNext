package storage

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"bsb/goapi/internal/status/metrics"
	"github.com/lib/pq"
)

func pgDSN(pg map[string]any, database, schema string, readOnly bool) string {
	params := []string{}
	add := func(key, value string) {
		params = append(params, key+"='"+strings.NewReplacer(`\`, `\\`, `'`, `\'`).Replace(value)+"'")
	}
	add("dbname", database)
	for _, key := range []string{"host", "port", "user", "password", "sslrootcert", "sslcert", "sslkey"} {
		if value := pg[key]; value != nil && fmt.Sprint(value) != "" {
			add(key, fmt.Sprint(value))
		}
	}
	sslmode := "disable"
	if pg["ssl"] == true {
		sslmode = "verify-full"
	}
	add("sslmode", text(pg, "sslmode", sslmode))
	options := text(pg, "options", "") + " -c search_path=" + schema
	if readOnly {
		options += " -c default_transaction_read_only=on"
	}
	add("options", strings.TrimSpace(options))
	return strings.Join(params, " ")
}

func pgCode(err error, code string) bool {
	var e *pq.Error
	return errors.As(err, &e) && string(e.Code) == code
}

func pgPool(pg map[string]any, dsn string, max any) (*sql.DB, error) {
	db, err := metrics.OpenPostgres(dsn)
	if err != nil {
		return nil, err
	}
	n, _ := strconv.Atoi(fmt.Sprint(max))
	if n <= 0 {
		n = 10
	}
	db.SetMaxOpenConns(n)
	db.SetMaxIdleConns(n)
	if ms, err := strconv.Atoi(fmt.Sprint(pg["idleTimeoutMillis"])); err == nil && ms > 0 {
		db.SetConnMaxIdleTime(time.Duration(ms) * time.Millisecond)
	}
	return db, nil
}

func validatePGConnection(pg map[string]any) error {
	if ssl, ok := pg["ssl"]; ok && ssl != nil {
		if _, ok := ssl.(bool); !ok {
			return fmt.Errorf("ssl must be a boolean; use sslmode, sslrootcert, sslcert and sslkey for lib/pq TLS settings")
		}
	}
	if strings.ContainsRune(text(pg, "db", "sponsorTimes"), 0) {
		return fmt.Errorf("invalid PostgreSQL database name")
	}
	return nil
}

func openPostgres(ctx context.Context, config, pg map[string]any, folder string, schemas []schema, create, readOnly bool) (*sql.DB, *sql.DB, error) {
	if err := validatePGConnection(pg); err != nil {
		return nil, nil, err
	}
	replica, _ := config["postgresReadOnly"].(map[string]any)
	for _, conn := range []map[string]any{pg, replica} {
		if conn["enabled"] == true && text(conn, "privateDB", "") != "" && conn["privateDB"] != conn["db"] {
			return nil, nil, fmt.Errorf("separate PostgreSQL privateDB requires database cutover")
		}
	}
	name := text(pg, "db", "sponsorTimes")
	public, err := pgPool(pg, pgDSN(pg, name, "public", readOnly), pg["max"])
	if err != nil {
		return nil, nil, err
	}
	err = public.PingContext(ctx)
	if create && pgCode(err, "3D000") {
		var admin *sql.DB
		admin, err = metrics.OpenPostgres(pgDSN(pg, "postgres", "public", false))
		if err == nil {
			_, err = admin.ExecContext(ctx, "CREATE DATABASE "+pq.QuoteIdentifier(name))
			admin.Close()
			if pgCode(err, "42P04") || pgCode(err, "23505") {
				err = public.PingContext(ctx)
			}
		}
	}
	if err != nil {
		public.Close()
		return nil, nil, err
	}
	maxPrivate := config["postgresPrivateMax"]
	if maxPrivate == nil {
		maxPrivate = pg["max"]
	}
	private, err := pgPool(pg, pgDSN(pg, name, "private", readOnly), maxPrivate)
	if err != nil {
		public.Close()
		return nil, nil, err
	}
	if err = initPostgres(ctx, public, schemas, folder, create, readOnly); err == nil {
		err = private.PingContext(ctx)
	}
	if err != nil {
		public.Close()
		private.Close()
		return nil, nil, err
	}
	return public, private, nil
}

func initPostgres(ctx context.Context, db *sql.DB, schemas []schema, folder string, create, readOnly bool) error {
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: readOnly})
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if !readOnly {
		// Serialize all instances inspecting and upgrading this database.
		if _, err = tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock(1778521392, 1)`); err != nil {
			return err
		}
	}
	var empty bool
	err = tx.QueryRowContext(ctx, `SELECT NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('public','private') AND c.relkind IN ('r','p','v','m','f','S'))`).Scan(&empty)
	if err != nil {
		return err
	}
	if empty && !create {
		return fmt.Errorf("missing PostgreSQL schemas and creation is disabled")
	}
	if empty {
		if _, err = tx.ExecContext(ctx, "CREATE SCHEMA IF NOT EXISTS private"); err != nil {
			return err
		}
	}
	for _, s := range schemas {
		if _, err = tx.ExecContext(ctx, "SET LOCAL search_path TO "+s.name); err != nil {
			return err
		}
		if err = migrate(ctx, tx, s, folder, empty, true, readOnly); err != nil {
			return fmt.Errorf("%s schema (check database cutover): %w", s.name, err)
		}
		if !readOnly {
			if _, err = tx.ExecContext(ctx, "SAVEPOINT apply_indexes"); err != nil {
				return err
			}
			if err = script(ctx, tx, filepath.Join(folder, "_"+s.prefix+"_indexes.sql"), true); err != nil {
				log.Printf("applying %s indexes: %v", s.name, err)
				if _, err = tx.ExecContext(ctx, "ROLLBACK TO SAVEPOINT apply_indexes"); err != nil {
					return err
				}
			}
			if _, err = tx.ExecContext(ctx, "RELEASE SAVEPOINT apply_indexes"); err != nil {
				return err
			}
		}
	}
	return tx.Commit()
}
