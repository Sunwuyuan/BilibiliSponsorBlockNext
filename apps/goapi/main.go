package main

import (
	"context"
	"database/sql"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"bsb/goapi/internal/cache"
	"bsb/goapi/internal/cid"
	"bsb/goapi/internal/config"
	"bsb/goapi/internal/federation"
	"bsb/goapi/internal/httpserver"
	"bsb/goapi/internal/identity"
	"bsb/goapi/internal/jobs"
	"bsb/goapi/internal/limits"
	"bsb/goapi/internal/locks"
	"bsb/goapi/internal/mirror"
	"bsb/goapi/internal/mutations"
	"bsb/goapi/internal/ports"
	"bsb/goapi/internal/rebsb"
	"bsb/goapi/internal/segments"
	"bsb/goapi/internal/site"
	"bsb/goapi/internal/status"
	"bsb/goapi/internal/storage"
	"bsb/goapi/internal/submission"
	"bsb/goapi/internal/telemetry"
	"bsb/goapi/internal/users"
	"bsb/goapi/internal/votes"
)

func handler(mux *http.ServeMux, store *cache.Store, db, private *sql.DB, postgres bool, cfg map[string]any) http.Handler {
	segments.Register(mux, db, postgres, cfg)
	users.Register(mux, db, postgres, cfg)
	site.Register(mux, db, postgres, cfg)
	mirror.Register(mux, db, postgres, cfg)
	mutations.Register(mux, db, private, postgres, cfg)
	locks.Register(mux, db, private, postgres, cfg)
	cid.Register(mux, db, private, postgres, cfg)
	votes.Register(mux, db, private, postgres, cfg)
	ports.Register(mux, db, private, postgres, cfg)
	submission.Register(mux, db, private, postgres, cfg)
	status.Register(mux, db, private, postgres, cfg)
	mode, _ := cfg["mode"].(string)
	mirrorCfg, _ := cfg["mirrorStatus"].(map[string]any)
	collector, _ := mirrorCfg["collector"].(map[string]any)
	enabled, _ := collector["enabled"].(bool)
	slow, _ := cfg["maxResponseTime"].(float64)
	routes := limits.WrapWithAuthentication(httpserver.Router(mux), db, postgres, cfg, func(next http.Handler) http.Handler { return federation.Wrap(mux, next) })
	return httpserver.NormalizeRoute(httpserver.Middleware(store.Wrap(httpserver.JSONBody(routes)), httpserver.Options{
		Mode: mode, MirrorCollector: enabled, Federation: os.Getenv("BSB_FEDERATION_ORIGIN") != "",
		SlowRequest: time.Duration(slow * float64(time.Millisecond)),
	}), mux)
}

const nodeDir = "/data"

func run(ctx context.Context, path, host string, node bool) error {
	if node {
		syscall.Umask(0077)
		if err := os.MkdirAll(nodeDir, 0700); err != nil {
			return err
		}
		// SQLite, federation state and caches all use relative paths.
		if err := os.Chdir(nodeDir); err != nil {
			return err
		}
		if err := config.InitNode(path, "/usr/src/app/databases"); err != nil {
			return fmt.Errorf("initialize node: %w", err)
		}
	}
	cfg, err := config.Load(path)
	if err != nil {
		return fmt.Errorf("load config: %w", err)
	}
	configureLogs(cfg)
	if cfg["mode"] == "rebsb-bridge" {
		return rebsb.Run(ctx, host, cfg)
	}
	db, private, pg, err := storage.Open(ctx, cfg)
	if err != nil {
		return fmt.Errorf("open database: %w", err)
	}
	defer db.Close()
	if private != nil && private != db {
		defer private.Close()
	}
	store, err := cache.New(cfg)
	if err != nil {
		return err
	}
	defer store.Close()
	probe, cancelProbe := context.WithTimeout(ctx, 5*time.Second)
	err = store.Ping(probe)
	cancelProbe()
	if err != nil {
		return fmt.Errorf("connect to Redis: %w", err)
	}
	if cfg["mode"] == "init-db-and-exit" {
		return nil
	}
	readers, err := storage.OpenReaders(ctx, cfg, db, private, pg)
	if err != nil {
		return fmt.Errorf("open read pools: %w", err)
	}
	defer readers.Close()
	wrap, shutdown, err := telemetry.Setup(ctx, path)
	if err != nil {
		return err
	}
	defer func() {
		flush, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := shutdown(flush); err != nil {
			slog.Error("telemetry shutdown", "error", err)
		}
	}()
	mux := http.NewServeMux()
	if err := federation.Register(mux, db, pg, cfg); err != nil {
		return fmt.Errorf("start federation: %w", err)
	}
	federation.SetCacheInvalidator(mux, func(ctx context.Context, segVideos []string, portVideos []string) {
		for _, vid := range segVideos {
			_ = store.InvalidateSegments(ctx, cache.SegmentTarget{VideoID: vid, CID: "*"})
		}
		if len(portVideos) > 0 {
			keys := make([]string, 0, len(portVideos)*2)
			for _, vid := range portVideos {
				keys = append(keys, "port.video.v1.videoID."+vid)
				if h := identity.Hash(vid, 1); len(h) >= 3 {
					keys = append(keys, "port.video.v1."+h[:3])
				}
			}
			_ = store.Invalidate(ctx, keys...)
		}
	})
	defer federation.Close(mux)
	server := &http.Server{
		BaseContext: func(net.Listener) context.Context { return storage.WithReaders(context.Background(), readers) },
		Handler:     wrap(handler(mux, store, db, private, pg, cfg)),
		ConnState:   status.ConnState,
		IdleTimeout: 65 * time.Second, ReadHeaderTimeout: 66 * time.Second, ReadTimeout: 15 * time.Second,
	}
	listener, err := net.Listen("tcp", net.JoinHostPort(host, fmt.Sprint(cfg["port"])))
	if err != nil {
		return err
	}
	defer listener.Close()
	workers, stopWorkers := context.WithCancel(ctx)
	waitJobs := jobs.Start(workers, db, private, pg, cfg)
	waitReporter := mirror.StartReporter(workers, db, private, pg, cfg)
	defer func() { stopWorkers(); waitReporter(); waitJobs() }()
	failure := make(chan error, 1)
	go func() { failure <- server.Serve(listener) }()
	slog.Info("Server started", "address", listener.Addr().String(), "mode", cfg["mode"])
	select {
	case err := <-failure:
		return err
	case <-ctx.Done():
		grace, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if err := server.Shutdown(grace); err != nil {
			_ = server.Close()
			return err
		}
		err := <-failure
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	}
}

func main() {
	path := flag.String("config", "config.json", "service JSON configuration file (paths are relative to the working directory)")
	node := flag.Bool("node", false, "run a standalone federation node in /data using the container's SQL schemas")
	host := flag.String("listen-host", "", "address on which to listen (defaults to all interfaces)")
	health := flag.Bool("healthcheck", false, "check the configured local server's readiness and exit")
	flag.Parse()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	var err error
	if *health {
		if *node && !filepath.IsAbs(*path) {
			*path = filepath.Join(nodeDir, *path)
		}
		err = checkReady(ctx, *path)
	} else {
		err = run(ctx, *path, *host, *node)
	}
	if err != nil {
		slog.Error("server stopped", "error", err)
		os.Exit(1)
	}
}

func configureLogs(cfg map[string]any) {
	level := slog.LevelWarn
	switch cfg["mode"] {
	case "development":
		level = slog.LevelDebug
	case "test":
		level = slog.LevelError
	}
	opts := &slog.HandlerOptions{Level: level, ReplaceAttr: func(_ []string, a slog.Attr) slog.Attr {
		switch a.Key {
		case slog.TimeKey:
			a.Key = "timestamp"
		case slog.MessageKey:
			a.Key = "message"
		}
		return a
	}}
	field := func(name string) string {
		if v := os.Getenv(name); v != "" {
			return v
		}
		return "unknown"
	}
	logger := slog.New(slog.NewJSONHandler(os.Stderr, opts)).With("service", "SponsorBlockServer", "version", field("BSB_GIT_COMMIT"), "region", field("DEPLOYMENT_REGION"), "instance", field("HOSTNAME"))
	slog.SetDefault(logger)
	slog.SetLogLoggerLevel(slog.LevelWarn)
}

func checkReady(ctx context.Context, path string) error {
	cfg, err := config.Load(path)
	// Docker runs the image health check in a separate process without -node.
	if path == "config.json" && errors.Is(err, os.ErrNotExist) {
		cfg, err = config.Load(filepath.Join(nodeDir, path))
	}
	if err != nil {
		return err
	}
	target := "http://" + net.JoinHostPort("127.0.0.1", fmt.Sprint(cfg["port"])) + "/api/ready"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return err
	}
	client := http.Client{Timeout: 4 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	r, err := client.Do(req)
	if err != nil {
		return err
	}
	defer r.Body.Close()
	if r.StatusCode != http.StatusOK {
		return fmt.Errorf("readiness returned HTTP %d", r.StatusCode)
	}
	return nil
}
