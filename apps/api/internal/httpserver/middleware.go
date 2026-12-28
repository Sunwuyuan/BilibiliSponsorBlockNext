package httpserver

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"net/http"
	"regexp"
	"strings"
	"time"
)

var requestID = regexp.MustCompile(`^[A-Za-z0-9._-]{8,128}$`)

type response struct {
	http.ResponseWriter
	status int
}

func (w *response) WriteHeader(code int) {
	if w.status == 0 && code >= 200 {
		w.status = code
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *response) Write(p []byte) (int, error) {
	if w.status == 0 {
		w.WriteHeader(http.StatusOK)
	}
	return w.ResponseWriter.Write(p)
}

func (w *response) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func correlationID(value string) string {
	if requestID.MatchString(value) {
		return value
	}
	var id [16]byte
	rand.Read(id[:])
	id[6] = (id[6] & 0x0f) | 0x40
	id[8] = (id[8] & 0x3f) | 0x80
	s := hex.EncodeToString(id[:])
	return s[:8] + "-" + s[8:12] + "-" + s[12:16] + "-" + s[16:20] + "-" + s[20:]
}

type Options struct {
	Mode            string
	MirrorCollector bool
	Federation      bool
	SlowRequest     time.Duration
}

func (o Options) permitsMirrorRequest(method, path string) bool {
	path = strings.ToLower(strings.TrimRight(path, "/"))
	switch method {
	case http.MethodGet, http.MethodHead:
		return path != "/api/voteonsponsortime" && path != "/api/viewedvideosponsortime"
	case http.MethodOptions:
		return true
	case http.MethodPost:
		if path == "/api/mirror/report" {
			return o.MirrorCollector
		}
		switch path {
		case "/api/federation/announce", "/api/federation/auth", "/api/federation/link", "/api/federation/admin/peers", "/api/federation/admin/permissions":
			return o.Federation
		}
	}
	return false
}

func Middleware(next http.Handler, options Options) http.Handler {
	role := options.Mode
	if role != "mirror" && role != "community-mirror" {
		role = "primary"
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		began := time.Now()
		id := correlationID(r.Header.Get("X-Request-ID"))
		w.Header().Set("X-Request-ID", id)
		w.Header().Set("X-BSB-Service-Role", role)
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "*")
		w.Header().Set("Access-Control-Allow-Headers", "*, Authorization")
		if strings.HasPrefix(r.URL.Path, "/api/") {
			w.Header().Set("Content-Security-Policy", "script-src 'none'; object-src 'none'")
		}
		if role != "primary" && !options.permitsMirrorRequest(r.Method, r.URL.Path) {
			w.Header().Set("Allow", "GET, HEAD, OPTIONS")
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.WriteHeader(http.StatusMethodNotAllowed)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": "read_only_mirror", "message": "This node does not accept writes"})
			return
		}
		result := &response{ResponseWriter: w}
		defer func() {
			if err := recover(); err != nil {
				if err == http.ErrAbortHandler {
					panic(err)
				}
				slog.Error("HTTP handler panicked", "requestID", id, "method", r.Method, "path", r.URL.Path)
				if result.status != 0 {
					panic(http.ErrAbortHandler)
				}
				result.Header().Del("Content-Length")
				result.Header().Del("Content-Encoding")
				result.Header().Set("Cache-Control", "no-store")
				result.Header().Set("Content-Type", "text/plain; charset=utf-8")
				result.WriteHeader(http.StatusInternalServerError)
				_, _ = result.Write([]byte(http.StatusText(http.StatusInternalServerError)))
			}
		}()
		next.ServeHTTP(result, r)
		elapsed := time.Since(began)
		status := result.status
		if status == 0 {
			status = http.StatusOK
		}
		if status < 500 && (options.SlowRequest <= 0 || elapsed < options.SlowRequest) {
			return
		}
		attrs := []any{"requestID", id, "method", r.Method, "path", r.URL.Path, "statusCode", status, "durationMs", elapsed.Milliseconds()}
		if status >= 500 {
			slog.Error("HTTP request failed", attrs...)
		} else {
			slog.Warn("HTTP request was slow", attrs...)
		}
	})
}
