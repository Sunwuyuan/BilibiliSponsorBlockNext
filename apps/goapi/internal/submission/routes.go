package submission

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"bsb/goapi/internal/cache"
	"bsb/goapi/internal/identity"
	"bsb/goapi/internal/status/metrics"
)

type category struct {
	Enabled, ExcludeFromCoverage bool
	MinimumSkipDuration          float64
	Actions                      []string
}
type handler struct {
	db         *sql.DB
	postgres   bool
	private    string
	cfg        object
	categories map[string]category
	active     sync.Map
	purge      *purger
}

func Register(mux *http.ServeMux, db, privateDB *sql.DB, postgres bool, config map[string]any) {
	h := &handler{db: db, postgres: postgres, private: "privateDB", cfg: config, purge: newPurger(config)}
	if postgres {
		h.private = "private"
	}
	raw, _ := json.Marshal(config["categories"])
	_ = json.Unmarshal(raw, &h.categories)
	mux.HandleFunc("POST /api/skipSegments", h.post)
}

// The view adapter converts numeric IDs with JavaScript Number.toString and preserves string IDs verbatim.
type viewID string

func (id *viewID) UnmarshalJSON(data []byte) error {
	var value any
	if err := json.Unmarshal(data, &value); err != nil {
		return err
	}
	switch v := value.(type) {
	case string:
		*id = viewID(v)
	case float64:
		if v == 0 {
			*id = "0"
			return nil
		}
		encoded, err := json.Marshal(v)
		if err != nil {
			return err
		}
		*id = viewID(encoded)
	default:
		return errors.New("expected a string or numeric Bilibili ID")
	}
	return nil
}

type page struct {
	CID      viewID
	Page     int
	Part     string
	Duration float64
}
type details struct {
	Owner struct {
		Mid  *viewID
		Name string
	}
	Title   string
	Pubdate int64
	Pages   []page
}

var client = http.Client{Timeout: 20 * time.Second}

func fetch(ctx context.Context, base, video string) (details, bool) {
	var result struct {
		Code *int
		Data details
	}
	req, err := http.NewRequestWithContext(ctx, "GET", strings.TrimRight(base, "/")+"/x/web-interface/view?bvid="+url.QueryEscape(video), nil)
	if err != nil {
		return details{}, false
	}
	resp, err := client.Do(req)
	if err != nil {
		return details{}, false
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return details{}, false
	}
	raw, e := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if e != nil || json.Unmarshal(raw, &result) != nil || result.Code == nil || *result.Code != 0 || result.Data.Owner.Mid == nil || len(result.Data.Pages) == 0 {
		return details{}, false
	}
	for _, p := range result.Data.Pages {
		if !digits.MatchString(string(p.CID)) || p.Duration < 0 {
			return details{}, false
		}
	}
	return result.Data, true
}
func (h *handler) post(w http.ResponseWriter, r *http.Request) {
	if h.cfg["mode"] == "mirror" || h.cfg["mode"] == "community-mirror" {
		w.Header().Set("Allow", "GET, HEAD, OPTIONS")
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(405)
		io.WriteString(w, `{"error":"read_only_mirror","message":"This node does not accept writes"}`)
		return
	}
	if h.cfg["readOnly"] == true {
		http.Error(w, "Internal Server Error", 500)
		return
	}
	in, err := parse(w, r, h.cfg)
	var result []object
	if err == nil {
		result, err = h.submit(r, &in)
	}
	if err != nil {
		var p problem
		if !errors.As(err, &p) {
			log.Printf("segment submission failed (%T)", err)
			p = problem{500, "Internal Server Error"}
		}
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(p.code)
		io.WriteString(w, p.message)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	json.NewEncoder(w).Encode(result)
}

type transaction struct {
	ctx     context.Context
	tx      *sql.Tx
	private string
}

func bind(q string) string {
	parts := strings.Split(q, "?")
	var b strings.Builder
	b.WriteString(parts[0])
	for i, p := range parts[1:] {
		b.WriteString("$")
		b.WriteString(strconv.Itoa(i + 1))
		b.WriteString(p)
	}
	return b.String()
}
func (t transaction) exec(q string, args ...any) error {
	_, err := t.tx.ExecContext(t.ctx, bind(q), args...)
	return err
}
func (t transaction) row(q string, args ...any) *sql.Row {
	return t.tx.QueryRowContext(t.ctx, bind(q), args...)
}
func (t transaction) rows(q string, args ...any) (*sql.Rows, error) {
	return t.tx.QueryContext(t.ctx, bind(q), args...)
}

func (h *handler) submit(r *http.Request, in *input) ([]object, error) {
	ctx := r.Context()
	base := text(h.cfg["bilibiliApiURL"])
	if base == "" {
		base = "https://api.bilibili.com"
	}
	d, ok := fetch(ctx, base, in.video)
	if !ok {
		if fallback := text(h.cfg["bilibiliFallbackApiURL"]); fallback != "" && fallback != base {
			d, ok = fetch(ctx, fallback, in.video)
		}
	}
	if in.cid == "" {
		if !ok {
			return nil, bad("视频不存在")
		}
		if len(d.Pages) > 1 {
			return nil, bad("暂不支持分P视频提交")
		}
		in.cid = string(d.Pages[0].CID)
	}
	idx := slices.IndexFunc(d.Pages, func(p page) bool { return string(p.CID) == in.cid })
	if idx < 0 {
		return nil, bad("cid有误！请刷新页面再试")
	}
	official := d.Pages[idx].Duration
	if in.duration == 0 || official > 0 && math.Abs(official-in.duration) >= 2 {
		in.duration = official
	}
	key := in.video + "." + in.cid
	if _, busy := h.active.LoadOrStore(key, true); busy {
		return nil, problem{429, "已有进行中的提交！"}
	}
	defer h.active.Delete(key)
	shared := metrics.RedisClient(ctx)
	unlock, acquired := lock(ctx, shared, "postSkipSegment:"+key)
	if !acquired {
		return nil, problem{429, "已有进行中的提交！"}
	}
	defer unlock()
	ip := strings.TrimSpace(strings.SplitN(r.Header.Get("X-Forwarded-For"), ",", 2)[0])
	if ip == "" {
		ip, _, _ = net.SplitHostPort(r.RemoteAddr)
		if ip == "" {
			ip = r.RemoteAddr
		}
	}
	if h.cfg["mode"] == "test" {
		ip = "127.0.0.1"
	}
	salt := text(h.cfg["globalSalt"])
	if h.cfg["globalSalt"] == nil {
		salt = "null"
	}
	ipHash := identity.Hash(ip+salt, 5000)
	tempVIP := false
	if shared != nil && *d.Owner.Mid != "" {
		owner, _ := shared.Get(ctx, "vip.temp."+in.actor).Result()
		tempVIP = owner == string(*d.Owner.Mid)
	}
	if h.db == nil {
		return nil, errors.New("database unavailable")
	}
	tx, err := h.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelSerializable})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	t := transaction{ctx, tx, h.private}
	if h.postgres {
		var locked bool
		if err = t.row(`SELECT pg_try_advisory_xact_lock(hashtext(?),hashtext(?))`, in.video, in.cid).Scan(&locked); err != nil {
			return nil, err
		}
		if !locked {
			return nil, problem{429, "已有进行中的提交！"}
		}
	}
	changed, err := h.syncDuration(t, in, official, len(d.Pages) == 1)
	if err != nil {
		return nil, err
	}
	if err = t.exec("SAVEPOINT submit_segments"); err != nil {
		return nil, err
	}
	targets := map[cache.SegmentTarget]bool{}
	result, err := h.write(t, in, d, official, tempVIP, ipHash, targets)
	if err != nil {
		var p problem
		if !errors.As(err, &p) {
			return nil, err
		}
		if rb := t.exec("ROLLBACK TO SAVEPOINT submit_segments"); rb != nil {
			return nil, rb
		}
	}
	if changed {
		targets[in.cacheTarget(in.actor)] = true
	}
	if e := tx.Commit(); e != nil {
		return nil, e
	}
	h.invalidate(context.WithoutCancel(ctx), targets)
	return result, err
}

func (h *handler) syncDuration(t transaction, in *input, official float64, single bool) (bool, error) {
	if official == 0 {
		return false, nil
	}
	const visible = `"videoID"=? AND cid=? AND service='YouTube' AND hidden=0 AND "shadowHidden"=0 AND "actionType"!='full' AND votes>-2`
	var count, matching int
	err := t.row(`SELECT count(*),count(CASE WHEN abs("videoDuration"-?)<2 THEN 1 END) FROM "sponsorTimes" WHERE `+visible+` AND "videoDuration"!=0`, official, in.video, in.cid).Scan(&count, &matching)
	if err != nil || count == 0 || matching > 0 {
		return false, err
	}
	if err = t.exec(`UPDATE "sponsorTimes" SET hidden=1 WHERE `+visible+` AND "videoDuration"!=?`, in.video, in.cid, official); err != nil {
		return false, err
	}
	for name, cat := range h.categories {
		if !cat.Enabled {
			continue
		}
		if err = t.exec(`DELETE FROM "lockCategories" WHERE "videoID"=? AND service='YouTube' AND (cid=? OR (cid='' AND ?)) AND category=? AND "actionType" IN ('skip','mute')`, in.video, in.cid, single, name); err != nil {
			return false, err
		}
	}
	return true, nil
}

func (h *handler) rules(s segment, duration float64, privileged bool) error {
	cat := h.categories[s.category]
	if !cat.Enabled {
		return bad("Category doesn't exist.")
	}
	if !slices.Contains(cat.Actions, s.action) {
		return bad("ActionType is not supported with this category.")
	}
	if s.start < 0 || s.end < s.start || duration > 0 && s.end > duration || s.action == "poi" && s.start != s.end || s.action == "full" && (s.start != 0 || s.end != 0) || s.action != "full" && s.action != "poi" && s.start == s.end {
		return bad("One of your segments times are invalid (too short, endTime before startTime, etc.)")
	}
	if !privileged {
		if s.action == "poi" && s.start < number(h.cfg, "poiMinimumStartTime", 2) {
			return bad("POI cannot be that early")
		}
		if s.action == "skip" && s.end-s.start < cat.MinimumSkipDuration {
			return bad(fmt.Sprintf("Segments must be longer than %g second long", cat.MinimumSkipDuration))
		}
	}
	return nil
}
