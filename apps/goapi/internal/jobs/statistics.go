package jobs

import (
	"bytes"
	"context"
	"database/sql"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"time"
)

//go:embed statistics.sql
var statisticsQuery string

var definitions = map[string]string{"dau": "当天至少提交一个片段的唯一用户数，不含系统用户 PORT", "dau24h": "截至镜像刷新时间最近 24 小时至少提交一个片段的唯一用户数，不含系统用户 PORT", "mau30": "截至当天最近 30 天至少提交一个片段的唯一用户数，不含系统用户 PORT", "submissions": "真实用户提交的片段数，不含系统用户 PORT", "skipCount": "计算时有效片段的累计跳过次数", "coveredVideos": "至少有一个当前有效社区片段的唯一视频数", "hourlyContribution": "最近 90 天按北京时间计算的日均小时贡献人数和提交量", "minutesSaved": "按当前有效片段时长和累计跳过次数估算的节省分钟数"}

func archivePool() (*sql.DB, error) {
	name := os.Getenv("ANALYTICS_DB_NAME")
	if name == "" {
		return nil, nil
	}
	env := func(a, b, fallback string) string {
		if s := os.Getenv(a); s != "" {
			return s
		}
		if s := os.Getenv(b); s != "" {
			return s
		}
		return fallback
	}
	u := url.URL{Scheme: "postgres", Host: net.JoinHostPort(env("ANALYTICS_DB_HOST", "POSTGRES_HOST", "localhost"), env("ANALYTICS_DB_PORT", "POSTGRES_PORT", "5432")), Path: "/" + name, User: url.UserPassword(env("ANALYTICS_DB_USER", "POSTGRES_USER", ""), env("ANALYTICS_DB_PASSWORD", "DB_PASSWORD", "")), RawQuery: "connect_timeout=5&sslmode=disable"}
	return sql.Open("postgres", u.String())
}

func refreshStatistics(ctx context.Context, path string) error {
	host := os.Getenv("POSTGRES_HOST")
	if host == "" {
		host = "localhost"
	}
	port := os.Getenv("POSTGRES_PORT")
	if port == "" {
		port = "5432"
	}
	u := url.URL{Scheme: "postgres", Host: net.JoinHostPort(host, port), Path: "/" + os.Getenv("POSTGRES_DB"), User: url.UserPassword(os.Getenv("POSTGRES_USER"), os.Getenv("DB_PASSWORD"))}
	q := url.Values{"sslmode": {"disable"}, "connect_timeout": {"5"}, "application_name": {"bsb-site"}, "options": {"-c default_transaction_read_only=on -c search_path=browser_reporting,public -c statement_timeout=90000"}}
	u.RawQuery = q.Encode()
	reporting, err := sql.Open("postgres", u.String())
	if err != nil {
		return err
	}
	defer reporting.Close()
	return statistics(ctx, reporting, path, time.Now())
}

func statistics(ctx context.Context, db *sql.DB, path string, now time.Time) error {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	analytics, err := archivePool()
	if err != nil {
		return err
	}
	if analytics != nil {
		defer analytics.Close()
	}
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		data = nil
		err = nil
		if analytics != nil {
			err = analytics.QueryRowContext(ctx, `SELECT payload || jsonb_build_object('activity',coalesce((SELECT jsonb_agg(payload ORDER BY date) FROM stats_daily),'[]'),'skipSnapshots',coalesce((SELECT jsonb_agg(payload ORDER BY source_updated_at) FROM stats_hourly_snapshot),'[]')) FROM stats_state WHERE id=1`).Scan(&data)
			if errors.Is(err, sql.ErrNoRows) {
				err = nil
			}
		}
	}
	if err != nil {
		return err
	}
	doc := object{}
	if len(data) > 0 {
		if err = decodeObject(data, &doc); err != nil {
			return err
		}
	}
	end := now.UTC().Truncate(time.Hour)
	source := timestamp(end)
	generated := timestamp(now)
	date := end.Add(8 * time.Hour).Format("2006-01-02")
	if err = db.QueryRowContext(ctx, statisticsQuery, date, end.UnixMilli()).Scan(&data); err != nil {
		return err
	}
	if err = decodeObject(data, &doc); err != nil {
		return err
	}
	summary := section(doc, "summary")
	if summary == nil {
		return fmt.Errorf("empty site statistics summary")
	}
	snaps, _ := doc["skipSnapshots"].([]any)
	kept := make([]any, 0, len(snaps)+1)
	for _, item := range snaps {
		s, _ := item.(object)
		if s["sourceUpdatedAt"] != source {
			kept = append(kept, item)
		}
	}
	doc["skipSnapshots"] = append(kept, object{"capturedAt": generated, "sourceUpdatedAt": source, "skipCount": summary["skipCount"], "totalSubmissions": summary["totalSubmissions"], "minutesSaved": summary["minutesSaved"]})
	doc["definitions"] = definitions
	doc["schemaVersion"] = 2
	doc["projectStartedAt"] = "2024-01-01"
	doc["timeZone"] = "Asia/Shanghai"
	doc["sourceUpdatedAt"] = source
	doc["generatedAt"] = generated
	dir := filepath.Dir(path)
	if err = os.MkdirAll(dir, 0755); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".statistics-*.json")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	defer f.Close()
	if err = json.NewEncoder(f).Encode(doc); err != nil {
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}
	if analytics != nil {
		if err = archiveStatistics(ctx, analytics, doc); err != nil {
			return err
		}
	}
	if err = ctx.Err(); err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}
func decodeObject(data []byte, out *object) error {
	d := json.NewDecoder(bytes.NewReader(data))
	d.UseNumber()
	return d.Decode(out)
}
func timestamp(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }

func archiveStatistics(ctx context.Context, db *sql.DB, doc object) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	state := object{}
	for k, v := range doc {
		if k != "activity" && k != "skipSnapshots" {
			state[k] = v
		}
	}
	payload, err := json.Marshal(state)
	if err != nil {
		return err
	}
	res, err := tx.ExecContext(ctx, `INSERT INTO stats_state(id,source_updated_at,generated_at,payload) VALUES(1,$1,$2,$3) ON CONFLICT(id) DO UPDATE SET source_updated_at=excluded.source_updated_at,generated_at=excluded.generated_at,payload=excluded.payload WHERE stats_state.source_updated_at <= excluded.source_updated_at`, doc["sourceUpdatedAt"], doc["generatedAt"], string(payload))
	if err != nil {
		return err
	}
	count, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if count != 1 {
		return fmt.Errorf("statistics archive contains newer snapshot")
	}
	for _, item := range []struct{ key, query string }{{"activity", `INSERT INTO stats_daily(date,payload) SELECT (v->>'date')::date,v FROM jsonb_array_elements($1) AS v ON CONFLICT(date) DO UPDATE SET payload=excluded.payload`}, {"skipSnapshots", `INSERT INTO stats_hourly_snapshot(source_updated_at,captured_at,payload) SELECT v->>'sourceUpdatedAt',v->>'capturedAt',v FROM jsonb_array_elements($1) AS v ON CONFLICT(source_updated_at) DO UPDATE SET captured_at=excluded.captured_at,payload=excluded.payload`}} {
		b, err := json.Marshal(doc[item.key])
		if err != nil {
			return err
		}
		if _, err = tx.ExecContext(ctx, item.query, string(b)); err != nil {
			return err
		}
	}
	return tx.Commit()
}
