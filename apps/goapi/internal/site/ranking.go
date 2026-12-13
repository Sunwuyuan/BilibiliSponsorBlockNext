package site

import (
	"fmt"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Keys are fixed by the registered endpoints and their allowlisted sort/category values.
type cacheEntry[T any] struct {
	sync.Mutex
	value T
	until time.Time
}

func cached[T any](s server, key string, ttl time.Duration, load func() (T, error)) (T, error) {
	v, _ := s.cache.LoadOrStore(key, &cacheEntry[T]{})
	entry := v.(*cacheEntry[T])
	entry.Lock()
	defer entry.Unlock()
	if time.Now().Before(entry.until) {
		return entry.value, nil
	}
	result, err := load()
	if err == nil {
		entry.value = result
		entry.until = time.Now().Add(ttl)
	} else if !entry.until.IsZero() {
		entry.until = time.Now().Add(time.Minute)
		return entry.value, nil
	}
	return result, err
}

var sortFields = []string{"minutes", "views", "submissions", "votes", "ports"}
var rankCategories = strings.Fields("sponsor intro outro interaction selfpromo music_offtopic preview poi_highlight filler exclusive_access padding jumpscare")
var integerPrefix = regexp.MustCompile(`^[+-]?\d+`)

// Combining the contributions before grouping keeps accounts that have only video bindings.
func (s server) ranked(r *http.Request, sort, category string) ([]object, error) {
	return cached(s, "rank/"+sort+"/"+category, time.Hour, func() ([]object, error) {
		votes, portVotes, minutes := "s.votes>-2", "p.votes>-2", `(s."endTime"-s."startTime")`
		having := ""
		args := []any{}
		if category != "" {
			cap := 86400.0
			if raw := os.Getenv("STATS_MAX_REWARD_TIME_PER_SEGMENT_SECONDS"); raw != "" {
				var err error
				cap, err = strconv.ParseFloat(raw, 64)
				if err != nil {
					return nil, err
				}
			}
			args = []any{cap, category}
			minutes = `(CASE WHEN ` + minutes + `>$1 THEN $1 ELSE ` + minutes + ` END)`
			votes = `s.votes>=0 AND s.category=$2`
			portVotes = "p.votes>=0"
			having = " HAVING sum(submissions)>0"
		}
		query := `WITH entries AS (
 SELECT coalesce(u."userName",s."userID") AS name,1 AS submissions,s.views,` + minutes + `/60.0*s.views AS minutes,s.votes,0 AS ports,s.category
 FROM "sponsorTimes" s LEFT JOIN "userNames" u USING ("userID") WHERE ` + votes + ` AND s."shadowHidden"!=1
 AND NOT EXISTS(SELECT 1 FROM "shadowBannedUsers" b WHERE b."userID"=s."userID")
 UNION ALL SELECT coalesce(u."userName",p."userID"),0,0,0,`
		if category != "" {
			query += "0"
		} else {
			query += "p.votes"
		}
		query += `,1,NULL FROM "portVideo" p LEFT JOIN "userNames" u USING ("userID") WHERE ` + portVotes + ` AND p.hidden=0 AND NOT EXISTS(SELECT 1 FROM "shadowBannedUsers" b WHERE b."userID"=p."userID"))
 SELECT name,sum(submissions) AS submissions,sum(views) AS views,sum(minutes) AS minutes,sum(votes) AS votes,sum(ports) AS ports`
		if category == "" {
			for _, c := range rankCategories {
				query += fmt.Sprintf(",count(*) FILTER(WHERE category='%s') AS %s", c, c)
			}
		}
		query += " FROM entries GROUP BY name" + having + " ORDER BY " + sort + " DESC,name LIMIT 100"
		return s.rows(r.Context(), query, args...)
	})
}

type pagination struct {
	Page  int `json:"page"`
	Size  int `json:"pageSize"`
	Pages int `json:"pages"`
	Total int `json:"total"`
}

func paginate(q url.Values, total int) (pagination, bool) {
	p := pagination{Page: 1, Size: 25, Total: total}
	for k, dst := range map[string]*int{"page": &p.Page, "pageSize": &p.Size} {
		if q.Has(k) {
			v := q.Get(k)
			if len(q[k]) != 1 || !pagePattern.MatchString(v) {
				return p, false
			}
			*dst, _ = strconv.Atoi(v)
		}
	}
	if p.Size > 100 {
		return p, false
	}
	p.Pages = (p.Total + p.Size - 1) / p.Size
	return p, true
}
func (p pagination) span() (int, int) {
	start := min(int64(p.Page-1)*int64(p.Size), int64(p.Total))
	return int(start), min(int(start)+p.Size, p.Total)
}

func (s server) leaderboard(w http.ResponseWriter, r *http.Request) error {
	q := r.URL.Query()
	n, err := strconv.Atoi(integerPrefix.FindString(strings.TrimSpace(q.Get("sortType"))))
	byCategory := strings.Contains(strings.ToLower(r.URL.Path), "category")
	category := ""
	if byCategory {
		category = q.Get("category")
	}
	if err != nil || n < 0 || n >= len(sortFields) || (byCategory && labels[category] == "") {
		http.Error(w, "Bad Request", 400)
		return nil
	}
	rows, err := s.ranked(r, sortFields[n], category)
	if err != nil {
		return err
	}
	data := object{}
	if q.Has("page") || q.Has("pageSize") {
		page, ok := paginate(q, len(rows))
		if !ok {
			http.Error(w, "Bad Request", 400)
			return nil
		}
		start, end := page.span()
		rows = rows[start:end]
		data["pagination"] = page
	}
	for api, field := range map[string]string{"userNames": "name", "viewCounts": "views", "totalSubmissions": "submissions", "minutesSaved": "minutes", "votes": "votes", "portVideo": "ports"} {
		vals := make([]any, 0, len(rows))
		for _, row := range rows {
			v := row[field]
			if field != "name" {
				v = numeric(v)
			}
			vals = append(vals, v)
		}
		data[api] = vals
	}
	if !byCategory && q.Get("categoryStats") == "true" {
		matrix := make([][]float64, 0, len(rows))
		for _, row := range rows {
			counts := make([]float64, len(rankCategories))
			for i, c := range rankCategories {
				counts[i] = numeric(row[c])
			}
			matrix = append(matrix, counts)
		}
		data["categoryStats"], data["categoryIds"] = matrix, rankCategories
	}
	return send(w, 200, data)
}
