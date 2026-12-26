package limits

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"io"
	"math/rand"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"bsb/goapi/internal/identity"
)

func integer(v any, fallback int) int {
	switch n := v.(type) {
	case int:
		return n
	case float64:
		return int(n)
	}
	return fallback
}

func clientIP(r *http.Request, test bool) string {
	if test {
		return "127.0.0.1"
	}
	forwarded, _, _ := strings.Cut(r.Header.Get("X-Forwarded-For"), ",")
	if ip := strings.TrimSpace(forwarded); ip != "" {
		return ip
	}
	if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil && host != "" {
		return host
	}
	if r.RemoteAddr != "" {
		return r.RemoteAddr
	}
	return "0.0.0.0"
}

func hash(value string, rounds int) string {
	return identity.Hash(value, rounds)
}

func voteUser(r *http.Request) string {
	if verified := identity.FederationUser(r.Context()); verified != "" {
		return verified
	}
	id := r.URL.Query().Get("userID")
	if id == "" && r.Body != nil {
		media, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if media == "application/json" {
			// Express accepts at most 100 KiB of JSON. Replay consumed bytes for the vote handler.
			body := r.Body
			data, err := io.ReadAll(io.LimitReader(body, 100*1024+1))
			r.Body = struct {
				io.Reader
				io.Closer
			}{io.MultiReader(bytes.NewReader(data), body), body}
			var payload map[string]json.RawMessage
			if err == nil && len(data) <= 100*1024 && json.Unmarshal(data, &payload) == nil {
				_ = json.Unmarshal(payload["userID"], &id)
			}
		}
	}
	if id == "" {
		return ""
	}
	return hash(id, 5000)
}

type rule struct {
	prefix, message   string
	window            time.Duration
	max, status       int
	pass, vote, stats bool
	count             increment
}

var counterHTTP = &http.Client{Timeout: 10 * time.Second}

// AuthenticatedCIDPost wraps the POST handler inside the CID package's VIP check.
// Construct the wrapper once at route registration so its local counter persists.
func AuthenticatedCIDPost(next http.Handler, config map[string]any) http.Handler {
	count := memoryCounter()
	var store *redisCounter
	if rc, _ := config["redis"].(map[string]any); rc["enabled"] == true {
		store = newRedisCounter(rc)
		count = store.increment
	}
	test := config["mode"] == "test"
	return store.handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := "rl:cidReplacement:" + hash(clientIP(r, test), 1)
		hits, err := count(r.Context(), key, time.Hour)
		if err != nil {
			http.Error(w, "Internal Server Error", http.StatusInternalServerError)
			return
		}
		if hits > 20 {
			sendLimit(w, r, 429, "Too many CID reports, please retry later")
			return
		}
		next.ServeHTTP(w, r)
	}))
}

func sendLimit(w http.ResponseWriter, r *http.Request, status int, message string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Content-Length", strconv.Itoa(len(message)))
	w.WriteHeader(status)
	if r.Method != http.MethodHead {
		_, _ = io.WriteString(w, message)
	}
}

// Wrap is installed after CORS, service mode, cache validation and JSON parsing.
// CID POST must apply its limit inside the CID handler after requireVIP succeeds.
// Redis-enabled wrappers implement io.Closer for standalone use without a cache middleware.
func Wrap(next http.Handler, db *sql.DB, postgres bool, config map[string]any) http.Handler {
	return WrapWithAuthentication(next, db, postgres, config, nil)
}

// WrapWithAuthentication counts sampled requests before federation can reject them,
// then makes the authenticated identity available to the vote limiter.
func WrapWithAuthentication(next http.Handler, db *sql.DB, postgres bool, config map[string]any, authenticate func(http.Handler) http.Handler) http.Handler {
	var store *redisCounter
	if rc, _ := config["redis"].(map[string]any); rc["enabled"] == true {
		store = newRedisCounter(rc)
	}
	rules := map[string]*rule{}
	add := func(path string, v rule) {
		if store != nil {
			v.count = store.increment
		} else {
			v.count = memoryCounter()
		}
		rules[path] = &v
	}
	for _, stats := range []struct{ name, prefix string }{{"contribution", "rl:contributions:"}, {"community", "rl:community:"}} {
		add("/api/"+stats.name+"stats", rule{
			prefix: stats.prefix, message: "Too many " + stats.name + " statistics requests",
			window: time.Minute, max: 60, status: 429, pass: true, stats: true,
		})
	}
	add("/api/myactivity", rule{prefix: "rl:activity:", message: "Too many activity requests", window: time.Minute, max: 60, status: 429, pass: true})
	if os.Getenv("BSB_FEDERATION_ORIGIN") != "" {
		add("federation", rule{prefix: "rl:federation:", message: "Too many federation requests", window: time.Minute, max: 60, status: 429, pass: true})
	}
	settings, _ := config["rateLimit"].(map[string]any)
	if config["redisRateLimit"] == true {
		for path, name := range map[string]string{"/api/voteonsponsortime": "vote", "/api/viewedvideosponsortime": "view"} {
			if c, ok := settings[name].(map[string]any); ok {
				msg, _ := c["message"].(string)
				add(path, rule{
					prefix: "rl:", message: msg, window: time.Duration(integer(c["windowMs"], 60000)) * time.Millisecond,
					max: integer(c["max"], 5), status: integer(c["statusCode"], 429),
					pass: c["passOnStoreError"] == true, vote: name == "vote",
				})
			}
		}
	}
	query := `SELECT COUNT(*) FROM "vipUsers" WHERE "userID"=$1`
	if postgres {
		query = `SELECT COUNT(*) FROM public."vipUsers" WHERE "userID"=$1`
	}
	test := config["mode"] == "test"
	var limited http.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := strings.ToLower(strings.TrimSuffix(r.URL.Path, "/"))
		v := rules[path]
		read := r.Method == "GET" || r.Method == "HEAD"
		if v != nil && !read && (v.stats || r.Method != "POST") {
			v = nil
		}
		if tail, ok := strings.CutPrefix(path, "/api/federation/"); ok {
			segment, _, _ := strings.Cut(tail, "/")
			switch segment {
			case "auth", "link", "announce", "admin":
				v = rules["federation"]
			}
		}
		if v != nil {
			if v.stats {
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Set("Cloudflare-CDN-Cache-Control", "no-store")
			}
			hits, err := v.count(r.Context(), v.prefix+hash(clientIP(r, test), 1), v.window)
			if err != nil && !v.pass {
				http.Error(w, "Internal Server Error", 500)
				return
			}
			if err == nil && hits > int64(v.max) {
				var vip int
				if v.vote {
					if user := voteUser(r); user != "" {
						if db == nil || db.QueryRowContext(r.Context(), query, user).Scan(&vip) != nil {
							http.Error(w, "Internal Server Error", 500)
							return
						}
					}
				}
				if vip == 0 {
					sendLimit(w, r, v.status, v.message)
					return
				}
			}
		}
		next.ServeHTTP(w, r)
	})
	if authenticate != nil {
		limited = authenticate(limited)
	}
	counterURL, _ := config["userCounterURL"].(string)
	if counterURL == "" {
		return store.handler(limited)
	}
	ratio := float64(integer(config["userCounterRatio"], 10))
	if f, ok := config["userCounterRatio"].(float64); ok {
		ratio = f
	}
	return store.handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodOptions && rand.Float64() < 1/ratio {
			endpoint := counterURL + "/api/v1/addIP?hashedIP=" + url.QueryEscape(clientIP(r, test))
			go func() {
				resp, err := counterHTTP.Post(endpoint, "", nil)
				if err == nil {
					defer resp.Body.Close()
					_, _ = io.Copy(io.Discard, resp.Body)
				}
			}()
		}
		limited.ServeHTTP(w, r)
	}))
}
