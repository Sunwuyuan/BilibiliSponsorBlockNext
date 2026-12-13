package mirror

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/x509"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
)

var processStart = time.Now()

// The legacy reporter has one timer per process. The first caller owns its
// context and later callers can also wait for that worker during shutdown.
var lifecycle struct {
	sync.Mutex
	done     chan struct{}
	sequence int64
}

func noRedirect(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

// StartReporter starts an immediate report followed by periodic reports. Cancel
// ctx and call the returned wait function before closing either database.
func StartReporter(ctx context.Context, db, private *sql.DB, postgres bool, config map[string]any) func() {
	s := newService(db, postgres, config)
	if s.reporter["enabled"] != true || ctx.Err() != nil {
		return func() {}
	}
	lifecycle.Lock()
	defer lifecycle.Unlock()
	if done := lifecycle.done; done != nil {
		return func() { <-done }
	}
	reporter, err := s.newReporter(private)
	if err != nil {
		slog.Error("Invalid mirror reporter configuration", "error", err)
		return func() {}
	}
	interval := max(int64(10), integer(s.reporter, "intervalSeconds", 60))
	if interval > math.MaxInt64/int64(time.Second) {
		slog.Error("Invalid mirror reporter interval")
		return func() {}
	}
	done := make(chan struct{})
	if s.redis["enabled"] == true {
		reporter.healthClient, err = redisClient(s.redis)
		if err != nil {
			slog.Warn("Invalid mirror reporter Redis configuration")
		}
	}
	lifecycle.done = done
	go func() {
		defer func() { lifecycle.Lock(); lifecycle.done = nil; close(done); lifecycle.Unlock() }()
		if reporter.healthClient != nil {
			defer reporter.healthClient.Close()
		}
		ticker := time.NewTicker(time.Duration(interval) * time.Second)
		defer ticker.Stop()
		for ctx.Err() == nil {
			if err := reporter.send(ctx); err != nil && ctx.Err() == nil {
				slog.Warn("Mirror report failed", "error", err)
			}
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	}()
	return func() { <-done }
}

// UpdateHeartbeat writes the primary's replicated heartbeat. Scheduling and
// writable-primary checks belong to the jobs service.
func UpdateHeartbeat(ctx context.Context, db *sql.DB) error {
	if db == nil {
		return errors.New("missing database")
	}
	_, err := db.ExecContext(ctx, `INSERT INTO config (key,value) VALUES ('mirrorHeartbeat',$1) ON CONFLICT (key) DO UPDATE SET value=excluded.value`, strconv.FormatInt(time.Now().UnixMilli(), 10))
	return err
}

type reporter struct {
	*service
	healthClient *redis.Client
	private      *sql.DB
	key          ed25519.PrivateKey
	urls         []string
	prevCPU      cpuTimes
	prevTraffic  *sample
}

func (s *service) newReporter(private *sql.DB) (*reporter, error) {
	der, err := decodeBase64(text(s.reporter, "privateKey"))
	if err != nil {
		return nil, errors.New("invalid mirror private key")
	}
	k, err := x509.ParsePKCS8PrivateKey(der)
	if err != nil {
		return nil, errors.New("invalid mirror private key")
	}
	key, ok := k.(ed25519.PrivateKey)
	if !ok || !idPattern.MatchString(text(s.reporter, "mirrorId")) {
		return nil, errors.New("invalid mirror key or ID")
	}
	var urls []string
	switch list := s.reporter["collectors"].(type) {
	case []string:
		urls = list
	case []any:
		for _, v := range list {
			u, _ := v.(string)
			urls = append(urls, u)
		}
	case string:
		for _, v := range strings.Split(list, ",") {
			if u := strings.TrimSpace(v); u != "" {
				urls = append(urls, u)
			}
		}
	}
	if len(urls) == 0 {
		return nil, errors.New("missing collector URLs")
	}
	for _, address := range urls {
		u, err := url.Parse(address)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.EscapedPath() != "/api/mirror/report" {
			return nil, errors.New("invalid collector URL")
		}
	}
	return &reporter{service: s, private: private, key: key, urls: urls, prevCPU: cpu()}, nil
}

func (r *reporter) build(ctx context.Context, stamp int64) object {
	role := text(r.config, "mode")
	if role != "mirror" && role != "community-mirror" {
		role = "primary"
	}
	commit := os.Getenv("BSB_GIT_COMMIT")
	if mode := text(r.config, "mode"); mode == "test" || mode == "development" {
		commit = mode
	}
	if commit == "" {
		commit = "unknown"
	}
	if len(commit) > 128 {
		commit = commit[:128]
	}
	data := pick(nil, "heartbeatUpdatedAt", "heartbeatAgeSeconds", "stale", "postgresSyncLagSeconds")
	deps := object{"api": true, "postgres": false, "redis": nil}
	var wg sync.WaitGroup
	var healthy bool
	var redisHealthy any
	var metrics object
	wg.Add(3)
	go func() {
		defer wg.Done()
		timeout, cancel := context.WithTimeout(ctx, time.Second)
		defer cancel()
		var one int
		healthy = r.db != nil && r.private != nil && r.db.QueryRowContext(timeout, "SELECT 1").Scan(&one) == nil && r.private.QueryRowContext(timeout, "SELECT 1").Scan(&one) == nil
	}()
	go func() {
		defer wg.Done()
		if r.redis["enabled"] == true {
			timeout, cancel := context.WithTimeout(ctx, time.Second)
			defer cancel()
			redisHealthy = r.healthClient != nil && r.healthClient.Ping(timeout).Err() == nil
		}
	}()
	go func() { defer wg.Done(); metrics = traffic(ctx, section(r.reporter, "nginxVts"), &r.prevTraffic) }()
	if r.db != nil {
		timeout, cancel := context.WithTimeout(ctx, time.Second)
		var value string
		if err := r.db.QueryRowContext(timeout, "SELECT value FROM config WHERE key = 'mirrorHeartbeat'").Scan(&value); err == nil {
			if t, e := strconv.ParseInt(value, 10, 64); e == nil && t > 0 {
				age := max(int64(0), (stamp-t)/1000)
				data["heartbeatUpdatedAt"] = t
				data["heartbeatAgeSeconds"] = age
				data["stale"] = age > integer(section(r.config, "mirror"), "maxStalenessSeconds", 300)
			}
		}
		cancel()
		if sub := text(r.reporter, "subscriptionName"); role == "mirror" && r.postgres && sub != "" {
			var lag float64
			timeout, cancel := context.WithTimeout(ctx, time.Second)
			if err := r.db.QueryRowContext(timeout, `SELECT EXTRACT(EPOCH FROM (clock_timestamp() - last_msg_receipt_time)) FROM pg_stat_subscription WHERE subname = $1 AND pid IS NOT NULL`, sub).Scan(&lag); err == nil && lag >= 0 && !math.IsInf(lag, 0) {
				data["postgresSyncLagSeconds"] = math.Round(lag*1000) / 1000
			}
			cancel()
		}
	}
	wg.Wait()
	deps["postgres"] = healthy
	deps["redis"] = redisHealthy
	return object{"version": 1, "role": role, "reportedAt": stamp, "commit": commit, "uptimeSeconds": int64(time.Since(processStart).Seconds()), "traffic": metrics, "data": data, "dependencies": deps, "resources": resources(&r.prevCPU), "capacity": object{"egressLimitMbps": r.reporter["egressLimitMbps"]}}
}

func (r *reporter) send(ctx context.Context) error {
	now := time.Now().UnixMilli()
	lifecycle.Lock()
	lifecycle.sequence = max(now, lifecycle.sequence+1)
	sequence := lifecycle.sequence
	lifecycle.Unlock()
	body, err := json.Marshal(r.build(ctx, now))
	if err != nil {
		return err
	}
	if int64(len(body)) > integer(r.collector, "maxBodyBytes", 16384) {
		return errors.New("mirror report exceeds size limit")
	}
	id, ts, seq := text(r.reporter, "mirrorId"), strconv.FormatInt(now, 10), strconv.FormatInt(sequence, 10)
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(r.key, signatureInput(id, ts, seq, body)))
	client := http.Client{Timeout: 10 * time.Second, CheckRedirect: noRedirect}
	var wg sync.WaitGroup
	errs := make([]error, len(r.urls))
	for i, address := range r.urls {
		wg.Add(1)
		go func() {
			defer wg.Done()
			req, err := http.NewRequestWithContext(ctx, "POST", address, bytes.NewReader(body))
			if err != nil {
				errs[i] = err
				return
			}
			req.Header.Set("Content-Type", "application/json")
			for k, v := range map[string]string{"ID": id, "Timestamp": ts, "Sequence": seq, "Signature": sig} {
				req.Header.Set("X-Mirror-"+k, v)
			}
			resp, err := client.Do(req)
			if err != nil {
				errs[i] = err
				return
			}
			resp.Body.Close()
			if resp.StatusCode/100 != 2 {
				errs[i] = fmt.Errorf("collector %s returned %d", req.URL.Host, resp.StatusCode)
			}
		}()
	}
	wg.Wait()
	return errors.Join(errs...)
}
