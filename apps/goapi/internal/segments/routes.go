package segments

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"bsb/goapi/internal/cache"
	"bsb/goapi/internal/identity"
	"bsb/goapi/internal/storage"
)

type api struct {
	mux               *http.ServeMux
	db                *sql.DB
	postgres          bool
	cats              map[string]category
	maxPrefix         int
	salt              string
	test              bool
	highLoadThreshold int
	cacheGroups       bool
	cacheTTL          time.Duration
}

func Register(mux *http.ServeMux, db *sql.DB, postgres bool, config map[string]any) {
	maxPrefix, err := strconv.Atoi(fmt.Sprint(config["maximumPrefix"]))
	if err != nil || maxPrefix == 0 {
		maxPrefix = 32
	}
	salt, _ := config["globalSalt"].(string)
	if config["globalSalt"] == nil {
		salt = "null"
	}
	pg, _ := config["postgres"].(map[string]any)
	threshold, err := strconv.Atoi(fmt.Sprint(pg["highLoadThreshold"]))
	if err != nil {
		threshold = 10
	}
	a := api{mux: mux, db: db, postgres: postgres, cats: categories(config), maxPrefix: maxPrefix, salt: salt, test: config["mode"] == "test", highLoadThreshold: threshold}
	a.cacheGroups, _ = config["useCacheForSegmentGroups"].(bool)
	redisCfg, _ := config["redis"].(map[string]any)
	expiry, err := strconv.Atoi(fmt.Sprint(redisCfg["expiryTime"]))
	if err != nil {
		expiry = 86400
	}
	a.cacheTTL = time.Duration(expiry) * time.Second
	for _, route := range []string{"skipSegments", "videoLabels"} {
		labels := route == "videoLabels"
		for _, suffix := range []string{"", "/{prefix}"} {
			mux.HandleFunc("GET /api/"+route+suffix, func(w http.ResponseWriter, r *http.Request) { a.read(w, r, labels) })
		}
	}
	mux.HandleFunc("GET /api/chapterNames", a.chapters)
	mux.HandleFunc("GET /api/segmentInfo", a.info)
	mux.HandleFunc("GET /api/searchSegments", a.search)
}

var hexPrefix = regexp.MustCompile(`^[a-fA-F0-9]+$`)
var positive = regexp.MustCompile(`^[1-9][0-9]*$`)

func fail(w http.ResponseWriter, status int, text string) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(status)
	fmt.Fprint(w, text)
}
func known(q url.Values, allowed string) bool {
	keys := strings.Fields(allowed)
	for k := range q {
		if !slices.Contains(keys, k) {
			return false
		}
	}
	return true
}

func list[T any](w http.ResponseWriter, r *http.Request, items []T, validator bool) {
	q := r.URL.Query()
	if items == nil {
		items = []T{}
	}
	var body any = items
	if q.Has("page") || q.Has("pageSize") {
		page, size := 1, 25
		for _, p := range []struct {
			name   string
			digits int
			dest   *int
		}{{"page", 9, &page}, {"pageSize", 3, &size}} {
			if vs, ok := q[p.name]; ok {
				if len(vs) != 1 || len(vs[0]) > p.digits || !positive.MatchString(vs[0]) {
					fail(w, 400, "Invalid pagination parameters.")
					return
				}
				*p.dest, _ = strconv.Atoi(vs[0])
			}
		}
		if size > 100 {
			fail(w, 400, "Invalid pagination parameters.")
			return
		}
		start := int(min(int64(len(items)), int64(page-1)*int64(size)))
		body = map[string]any{"items": items[start:min(start+size, len(items))], "pagination": map[string]int{"page": page, "pageSize": size, "total": len(items), "pages": (len(items) + size - 1) / size}}
		validator = false
	}
	data, err := json.Marshal(body)
	if err != nil {
		fail(w, 500, "Internal Server Error")
		return
	}
	if etag := w.Header().Get("ETag"); validator && etag != "" {
		for _, v := range strings.Split(r.Header.Get("If-None-Match"), ",") {
			v = strings.TrimSpace(v)
			if strings.TrimPrefix(v, "W/") == etag || v == "*" {
				w.WriteHeader(304)
				return
			}
		}
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Write(data)
}

func (a api) read(w http.ResponseWriter, r *http.Request, labels bool) {
	q := listQuery(r.URL)
	prefix := strings.ToLower(r.PathValue("prefix"))
	byHash := prefix != ""
	video := q.Get("videoID")
	cid := ""
	if !labels {
		allowed := "page pageSize category categories actionType actionTypes service"
		if !byHash {
			allowed += " videoID cid"
		}
		if !known(q, allowed) {
			fail(w, 400, "Unknown query parameter.")
			return
		}
	}
	if byHash {
		if len(prefix) < 4 || len(prefix) > a.maxPrefix || !hexPrefix.MatchString(prefix) {
			fail(w, 400, "Hash prefix does not match format requirements.")
			return
		}
	} else if video == "" {
		fail(w, 400, "videoID not specified")
		return
	}
	var cats, actions []string
	if !labels {
		cid = q.Get("cid")
		if q.Has("cid") && (len(q["cid"]) != 1 || !positive.MatchString(cid)) {
			fail(w, 400, "cid parameter does not match format requirements.")
			return
		}
		for k, v := range a.cats {
			if v.Enabled {
				cats = append(cats, k)
			}
		}
		var errs, actionErrs []string
		cats, errs = filter(q, "category", "categories", cats)
		actions, actionErrs = filter(q, "actionType", "actionTypes", []string{"skip", "mute", "full", "poi"})
		errs = append(errs, actionErrs...)
		if len(errs) > 0 {
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.WriteHeader(400)
			json.NewEncoder(w).Encode(errs)
			return
		}
	}
	ctx := r.Context()
	labelKey := ""
	if byHash && len(prefix) == 4 && labels {
		labelKey = cache.FromContext(ctx).LabelsHashKey(prefix, service)
		var hits labelCollection
		if cachedRead(ctx, labelKey, &hits) {
			publicHeaders(w, prefix)
			setValidator(w, r, "videoLabelHash", prefix)
			list(w, r, []videoGroup(hits), true)
			return
		}
	}
	items, err := a.records(ctx, video, prefix, labels)
	if err != nil {
		fail(w, 500, "Internal Server Error")
		return
	}
	type page struct{ video, cid string }
	var order []page
	groups := map[page][]segment{}
	var owner string
	reputations := map[string]float64{}
	highLoad := a.postgres && a.db.Stats().InUse > a.highLoadThreshold
	private := false
	for i := range items {
		s := items[i].segment()
		c := a.cats[s.Category]
		if !c.Enabled || !slices.Contains(c.Actions, s.Action) {
			continue
		}
		private = private || (!labels && s.shadow != 0)
		if (!byHash && s.video != video) || (cid != "" && s.CID != cid) || s.hidden != 0 || s.Votes <= -2 || (labels && (s.shadow != 0 || s.Action != "full")) {
			continue
		}
		if s.shadow != 0 {
			if highLoad {
				continue
			}
			if owner == "" {
				owner = a.ownerHash(r)
			}
			if !a.belongs(r.Context(), s, owner) {
				continue
			}
		}
		k := page{s.video, s.CID}
		if groups[k] == nil {
			order = append(order, k)
		}
		groups[k] = append(groups[k], s)
	}
	var out []videoGroup
	index := map[string]int{}
	var direct []any
	for _, k := range order {
		var selected []any
		if labels {
			s := groups[k][0]
			for _, other := range groups[k][1:] {
				if other.Locked > s.Locked || (other.Locked == s.Locked && a.cats[other.Category].FullVideoPriority < a.cats[s.Category].FullVideoPriority) {
					s = other
				}
			}
			if byHash {
				selected = append(selected, struct {
					CID      string `json:"cid"`
					Category string `json:"category"`
				}{s.CID, s.Category})
			} else {
				selected = append(selected, map[string]any{"cid": s.CID, "category": s.Category, "UUID": s.UUID, "videoDuration": s.Duration, "locked": s.Locked, "votes": s.Votes})
			}
		} else {
			winners := a.selectPage(ctx, groups[k], reputations, highLoad)
			for i := range winners {
				s := &winners[i]
				if slices.Contains(cats, s.Category) && slices.Contains(actions, s.Action) {
					selected = append(selected, s)
				}
			}
		}
		if len(selected) == 0 {
			continue
		}
		if !byHash {
			direct = append(direct, selected...)
			continue
		}
		i, ok := index[k.video]
		if !ok {
			i = len(out)
			index[k.video] = i
			out = append(out, videoGroup{Video: k.video})
		}
		out[i].Segments = append(out[i].Segments, selected...)
	}
	if private {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Cloudflare-CDN-Cache-Control", "no-store")
	} else if byHash {
		kind := "skipSegmentsHash"
		if labels {
			kind = "videoLabelHash"
			if labelKey != "" {
				cachedWrite(ctx, labelKey, labelCollection(out), segmentTTL)
			}
		}
		publicHeaders(w, prefix)
		setValidator(w, r, kind, prefix)
	} else if !labels && len(direct) > 0 {
		setValidator(w, r, "skipSegments", video)
	}
	if byHash {
		list(w, r, out, !private)
	} else {
		list(w, r, direct, !private && !labels && len(direct) > 0)
	}
}

func (a api) ownerHash(r *http.Request) string {
	ip := strings.TrimSpace(strings.SplitN(r.Header.Get("X-Forwarded-For"), ",", 2)[0])
	if ip == "" {
		ip, _, _ = net.SplitHostPort(r.RemoteAddr)
		if ip == "" {
			ip = r.RemoteAddr
		}
	}
	if a.test {
		ip = "127.0.0.1"
	}
	return identity.Hash(ip+a.salt, 5000)
}

func (a api) belongs(ctx context.Context, s segment, owner string) bool {
	ctx, cancel := context.WithTimeout(ctx, 150*time.Millisecond)
	defer cancel()
	type ipRow struct {
		Hash string `json:"hashedIP"`
	}
	var ips []ipRow
	key := fmt.Sprintf("segments.v2.%s.videoID.%s.%s.shadow.%d", service, s.video, s.CID, s.submitted)
	if !cachedRead(ctx, key, &ips) {
		var err error
		ips, err = storage.ReadPrivate(ctx, a.db, func(ctx context.Context, q storage.ReadQueries) ([]ipRow, error) {
			schema := "private"
			if !a.postgres {
				schema = "main"
				if q == a.db {
					schema = "privateDB"
				}
			}
			rows, err := q.QueryContext(ctx, `SELECT "hashedIP" FROM `+schema+`."sponsorTimes" WHERE "videoID"=$1 AND (cid=$2 OR cid IS NULL OR cid='') AND "timeSubmitted"=$3 AND service='YouTube'`, s.video, s.CID, s.submitted)
			if err != nil {
				return nil, err
			}
			defer rows.Close()
			found := []ipRow{}
			for rows.Next() {
				var ip ipRow
				if err := rows.Scan(&ip.Hash); err != nil {
					return nil, err
				}
				found = append(found, ip)
			}
			return found, rows.Err()
		})
		if err != nil {
			return false
		}
		cachedWrite(ctx, key, ips, a.cacheTTL)
	}
	return slices.ContainsFunc(ips, func(ip ipRow) bool { return ip.Hash == owner })
}
