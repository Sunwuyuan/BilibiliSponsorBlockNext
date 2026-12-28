package jobs

import (
	"archive/zip"
	"bufio"
	"context"
	"database/sql"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

var identifier = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

func dumpDatabase(ctx context.Context, db *sql.DB, postgres bool, cfg object) error {
	tables, _ := cfg["tables"].([]any)
	if len(tables) == 0 {
		return fmt.Errorf("no tables configured")
	}
	dir := text(cfg, "appExportPath")
	if err := os.MkdirAll(dir, 0755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".database-*.zip")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	defer tmp.Close()
	stage, err := os.MkdirTemp(dir, ".export-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	now := time.Now().UTC()
	dated := filepath.Join(dir, fmt.Sprintf("%s-%d", now.Format("2006-01-02"), now.UnixMilli()))
	var options *sql.TxOptions
	if postgres {
		options = &sql.TxOptions{ReadOnly: true, Isolation: sql.LevelRepeatableRead}
	}
	tx, err := db.BeginTx(ctx, options)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	z := zip.NewWriter(tmp)
	seen := map[string]bool{}
	for _, table := range tables {
		spec, _ := table.(object)
		name := text(spec, "name")
		if !identifier.MatchString(name) || seen[name] {
			return fmt.Errorf("invalid or duplicate table %q", name)
		}
		seen[name] = true
		entry, err := z.Create(name + ".csv")
		if err != nil {
			return err
		}
		q := `SELECT * FROM "` + name + `"`
		if postgres {
			q = `SELECT * FROM public."` + name + `"`
		}
		csv, err := os.Create(filepath.Join(stage, name+".csv"))
		if err != nil {
			return err
		}
		err = writeTable(ctx, tx, q, io.MultiWriter(csv, entry))
		closeErr := csv.Close()
		if err == nil {
			err = closeErr
		}
		if err != nil {
			return fmt.Errorf("export %s: %w", name, err)
		}
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	if err = z.Close(); err != nil {
		return err
	}
	if err = tmp.Close(); err != nil {
		return err
	}
	if err = ctx.Err(); err != nil {
		return err
	}
	path := filepath.Join(dir, "database.zip")
	if err = os.Rename(stage, dated); err != nil {
		return err
	}
	if err = os.Rename(tmp.Name(), path); err != nil {
		return err
	}
	if upload := section(cfg, "s3Upload"); upload["enabled"] == true {
		return uploadDump(ctx, path, upload)
	}
	return nil
}

// PostgreSQL COPY CSV distinguishes NULL (bare empty field) from empty text ("").
func csvField(value string) string {
	if value == "" || value == `\.` || strings.ContainsAny(value, ",\"\r\n") {
		return `"` + strings.ReplaceAll(value, `"`, `""`) + `"`
	}
	return value
}

func writeTable(ctx context.Context, tx *sql.Tx, query string, w io.Writer) error {
	rows, err := tx.QueryContext(ctx, query)
	if err != nil {
		return err
	}
	defer rows.Close()
	columns, err := rows.Columns()
	if err != nil {
		return err
	}
	out := bufio.NewWriter(w)
	values := make([]*string, len(columns))
	args := make([]any, len(columns))
	fields := make([]string, len(columns))
	for i, c := range columns {
		args[i] = &values[i]
		fields[i] = csvField(c)
	}
	write := func() error { _, err := out.WriteString(strings.Join(fields, ",") + "\n"); return err }
	if err = write(); err != nil {
		return err
	}
	for rows.Next() {
		if err = rows.Scan(args...); err != nil {
			return err
		}
		for i, v := range values {
			fields[i] = ""
			if v != nil {
				fields[i] = csvField(*v)
			}
		}
		if err = write(); err != nil {
			return err
		}
	}
	if err = rows.Err(); err != nil {
		return err
	}
	return out.Flush()
}
