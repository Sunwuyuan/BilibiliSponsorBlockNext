package site

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"bsb/goapi/internal/federation"
)

var chromeUsers = regexp.MustCompile(`(?i)<title>users: ([\d,.]+)([km]?)</title>`)

func fetchCount(ctx context.Context, url, field string) (float64, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return 0, err
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, err
	}
	defer res.Body.Close()
	if res.StatusCode/100 != 2 {
		return 0, fmt.Errorf("count source returned HTTP %d", res.StatusCode)
	}
	reader := io.LimitReader(res.Body, 2<<20)
	if field == "" {
		b, err := io.ReadAll(reader)
		if err != nil {
			return 0, err
		}
		m := chromeUsers.FindStringSubmatch(string(b))
		if m == nil {
			return 0, fmt.Errorf("missing chrome user count")
		}
		n, err := strconv.ParseFloat(strings.ReplaceAll(m[1], ",", ""), 64)
		return n * map[string]float64{"": 1, "k": 1e3, "m": 1e6}[strings.ToLower(m[2])], err
	}
	var doc map[string]json.RawMessage
	if err := json.NewDecoder(reader).Decode(&doc); err != nil {
		return 0, err
	}
	return strconv.ParseFloat(string(doc[field]), 64)
}

func (s server) audience(r *http.Request) (float64, float64) {
	type result struct {
		source string
		n      float64
	}
	sources := map[string][2]string{"chrome": {"https://img.shields.io/chrome-web-store/users/kafcjihdjkahachlchkgnmpiompjnoid", ""}, "firefox": {"https://addons.mozilla.org/api/v5/addons/addon/bsbn/", "average_daily_users"}, "edge": {"https://microsoftedge.microsoft.com/addons/getproductdetailsbycrxid/khkeolgobhdoloioehjgfpobjnmagfha", "activeInstallCount"}}
	if base := os.Getenv("STATS_USER_COUNTER_URL"); base != "" {
		sources["counter"] = [2]string{strings.TrimRight(base, "/") + "/api/v1/userCount", "userCount"}
	}
	results := make(chan result, len(sources))
	for key, source := range sources {
		go func() {
			n, _ := cached(s, "audience/"+key, 14*time.Hour, func() (float64, error) {
				ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
				defer cancel()
				return fetchCount(ctx, source[0], source[1])
			})
			results <- result{key, n}
		}()
	}
	active, counter := 0.0, 0.0
	for range sources {
		v := <-results
		if v.source == "counter" {
			counter = v.n
		} else {
			active += v.n
		}
	}
	return active, math.Max(active, counter)
}

func (s server) total(w http.ResponseWriter, r *http.Request) error {
	type totals struct {
		submissions    int64
		views, minutes float64
	}
	v, err := cached(s, "totals", time.Hour, func() (totals, error) {
		var t totals
		err := s.db.QueryRowContext(r.Context(), `SELECT count(*),coalesce(sum(views),0),coalesce(sum(("endTime"-"startTime")/60.0*views),0) FROM "sponsorTimes" WHERE "shadowHidden"!=1 AND votes>=0`).Scan(&t.submissions, &t.views, &t.minutes)
		return t, err
	})
	if err != nil {
		return err
	}
	remote, err := federation.Community(r.Context(), s.mux, time.Now())
	if err != nil {
		return err
	}
	var users int64
	if r.URL.Query().Get("countContributingUsers") == "true" {
		users, err = cached(s, "users", time.Hour, func() (int64, error) {
			var n int64
			err := s.db.QueryRowContext(r.Context(), `SELECT count(DISTINCT "userID") FROM "sponsorTimes"`).Scan(&n)
			return n, err
		})
		if err != nil {
			return err
		}
		users += remote.TotalContributorsAll
	}
	counts, _ := cached(s, "audience", 14*time.Hour, func() ([2]float64, error) { active, api := s.audience(r); return [2]float64{active, api}, nil })
	return send(w, 200, object{"totalSubmissions": v.submissions + remote.TotalSubmissions, "viewCount": v.views, "minutesSaved": math.Floor(v.minutes + 0.5), "userCount": users, "activeUsers": counts[0], "apiUsers": counts[1]})
}
