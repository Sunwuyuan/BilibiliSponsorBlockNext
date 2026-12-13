package submission

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"mime"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf16"

	"bsb/goapi/internal/identity"
)

type object = map[string]any

type problem struct {
	code    int
	message string
}

func (p problem) Error() string { return p.message }
func bad(s string) error        { return problem{400, s} }

type segment struct {
	category, action string
	start, end       float64
	raw              []any
}
type input struct {
	video, cid, user, actor, agent string
	signed                         bool
	duration                       float64
	segments                       []segment
}

var decimal = regexp.MustCompile(`^-?(?:\d+(?:\.\d+)?|\.\d+)$`)
var digits = regexp.MustCompile(`^[1-9][0-9]*$`)
var bvid = regexp.MustCompile(`^BV[0-9A-Za-z]{10}$`)
var linkID = regexp.MustCompile(`video/(BV[0-9A-Za-z]{10})(?:/|$)`)

func numeric(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		return x, true
	case string:
		if decimal.MatchString(x) {
			n, e := strconv.ParseFloat(x, 64)
			return n, e == nil
		}
	}
	return 0, false
}
func number(cfg object, key string, fallback float64) float64 {
	if n, ok := cfg[key].(int); ok {
		return float64(n)
	}
	if n, ok := numeric(cfg[key]); ok {
		return n
	}
	return fallback
}
func text(v any) string { s, _ := v.(string); return s }

func parse(w http.ResponseWriter, r *http.Request, cfg object) (in input, err error) {
	q, e := url.ParseQuery(r.URL.RawQuery)
	if e != nil {
		return in, bad("Unknown parameter.")
	}
	body := object{}
	media, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if media == "application/json" {
		data, e := io.ReadAll(http.MaxBytesReader(w, r.Body, 100<<10))
		var limit *http.MaxBytesError
		if errors.As(e, &limit) {
			return in, problem{413, "Payload Too Large"}
		}
		if e != nil || (len(data) > 0 && (json.Unmarshal(data, &body) != nil || body == nil)) {
			return in, bad("Invalid JSON")
		}
	}
	shared := []string{"videoID", "cid", "userID", "service", "videoDuration", "userAgent"}
	for k := range body {
		if !slices.Contains(shared, k) && k != "segments" {
			return in, bad("Unknown parameter.")
		}
	}
	for k, v := range q {
		if len(v) != 1 || !(slices.Contains(shared, k) || slices.Contains([]string{"startTime", "endTime", "category", "actionType", "description"}, k)) {
			return in, bad("Unknown parameter.")
		}
		if x, ok := body[k]; ok && k != "service" && fmt.Sprint(x) != v[0] {
			return in, bad("Conflicting " + k + " values in query and body.")
		}
		body[k] = v[0]
	}
	raw, has := body["segments"]
	items, ok := raw.([]any)
	if has && (!ok || len(items) == 0) {
		return in, bad("No valid segments.")
	}
	if !has {
		items = []any{object{"segment": []any{q.Get("startTime"), q.Get("endTime")}, "category": q.Get("category"), "actionType": body["actionType"], "description": body["description"]}}
	}
	seen := map[struct {
		start, end float64
		cat, act   string
	}]bool{}
	for _, item := range items {
		s, _ := item.(object)
		pair, _ := s["segment"].([]any)
		cat, ok := s["category"].(string)
		if len(pair) != 2 || !ok {
			return in, bad("No valid segments.")
		}
		start, a := numeric(pair[0])
		end, b := numeric(pair[1])
		if !a || !b {
			if has {
				return in, bad("No valid segments.")
			}
			return in, bad("No valid segment time.")
		}
		if s["description"] != nil && s["description"] != "" {
			return in, bad("No valid segment description.")
		}
		act := text(s["actionType"])
		if s["actionType"] == nil {
			act = "skip"
		}
		key := struct {
			start, end float64
			cat, act   string
		}{start, end, cat, act}
		if seen[key] {
			return in, bad("No valid duplicate segments.")
		}
		seen[key] = true
		in.segments = append(in.segments, segment{cat, act, start, end, pair})
	}
	if v, ok := body["videoDuration"]; ok {
		n, valid := numeric(v)
		if !valid || n < 0 {
			return in, bad("No valid videoDuration.")
		}
		in.duration = n
	}
	if v, ok := body["cid"]; ok {
		in.cid = text(v)
		if n, ok := v.(float64); ok && n == math.Trunc(n) && n <= 9007199254740991 {
			in.cid = strconv.FormatFloat(n, 'f', 0, 64)
		}
		if !digits.MatchString(in.cid) {
			return in, bad("No valid cid. cid有误")
		}
	}
	in.user = text(body["userID"])
	in.actor = identity.FederationUser(r.Context())
	in.signed = in.actor != ""
	if in.signed {
		if _, present := body["userID"]; present {
			return in, problem{401, "ambiguous principal"}
		}
		in.user = in.actor
	} else if r.Header.Get("X-BSB-Auth") != "" {
		return in, problem{401, "invalid or replayed authentication"}
	}
	if in.user == "" {
		return in, bad("No userID provided")
	}
	minimum := int(number(cfg, "minUserIDLength", 30))
	if len(utf16.Encode([]rune(in.user))) < minimum {
		return in, bad(fmt.Sprintf("No valid userID. 私人用户ID至少 %d 个字符长", minimum))
	}
	if !in.signed {
		in.actor = identity.Hash(in.user, 5000)
	}
	in.video = text(body["videoID"])
	if in.video == "" {
		return in, bad("No valid videoID.")
	}
	if cfg["mode"] != "test" && !bvid.MatchString(in.video) {
		decoded, _ := url.PathUnescape(in.video)
		m := linkID.FindStringSubmatch(decoded)
		if len(m) != 2 {
			return in, bad("No valid videoID. 无法提取BVID")
		}
		in.video = m[1]
	}
	if v, ok := body["userAgent"]; ok {
		in.agent = text(v)
	} else if origin := r.Header.Get("Origin"); origin != "" {
		pieces := strings.Split(origin, "://")
		in.agent = pieces[len(pieces)-1]
		if v := r.Header.Get("X-Ext-Version"); v != "" {
			in.agent += "/" + v
		}
	}
	return in, nil
}
