package cache

import (
	"bsb/goapi/internal/status/metrics"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

func categorySignature(cfg map[string]any) string {
	defs, _ := cfg["categories"].(map[string]any)
	names, resolved := cfg["categoryOrder"].([]string)
	if !resolved {
		if sig, _ := cfg["categoryConfigSignature"].(string); sig != "" {
			return sig
		}
		names = fallbackCategoryOrder(cfg, defs)
	}
	return hashCategories(names, defs)
}

func fallbackCategoryOrder(cfg, defs map[string]any) []string {
	names := strings.Fields("sponsor selfpromo exclusive_access interaction intro outro preview music_offtopic filler poi_highlight padding jumpscare")
	if enabled, ok := cfg["categoryList"].([]any); ok {
		for _, v := range enabled {
			if n, ok := v.(string); ok && !slices.Contains(names, n) {
				names = append(names, n)
			}
		}
	}
	var rest []string
	for n := range defs {
		if !slices.Contains(names, n) {
			rest = append(rest, n)
		}
	}
	slices.Sort(rest)
	return append(names, rest...)
}

func hashCategories(names []string, defs map[string]any) string {
	var b bytes.Buffer
	b.WriteByte('{')
	for _, name := range names {
		d, ok := defs[name].(map[string]any)
		if !ok {
			continue
		}
		if b.Len() > 1 {
			b.WriteByte(',')
		}
		key, _ := json.Marshal(name)
		b.Write(key)
		b.WriteString(":{")
		for i, k := range []string{"enabled", "sponsorBlock", "minimumSkipDuration", "excludeFromCoverage", "fullVideoPriority", "actions"} {
			if i > 0 {
				b.WriteByte(',')
			}
			fmt.Fprintf(&b, "%q:", k)
			// JSON.stringify normalizes negative zero to zero.
			if n, ok := d[k].(float64); ok && n == 0 {
				b.WriteByte('0')
				continue
			}
			v, _ := json.Marshal(d[k])
			b.Write(v)
		}
		b.WriteByte('}')
	}
	b.WriteByte('}')
	sum := sha256.Sum256(b.Bytes())
	return hex.EncodeToString(sum[:8])
}

func hashVideo(id string) string            { sum := sha256.Sum256([]byte(id)); return hex.EncodeToString(sum[:]) }
func SegmentsKey(id, service string) string { return "segments.v5." + service + ".videoID." + id }
func SegmentsHashKey(prefix, service string) string {
	return "segments.v5." + service + "." + prefix[:min(4, len(prefix))]
}
func (s *Store) LabelsKey(id, service string) string {
	return "labels.v2." + service + "." + s.signature + ".videoID." + id
}
func (s *Store) LabelsHashKey(prefix, service string) string {
	return "labels.hash.v3." + service + "." + s.signature + "." + strings.ToLower(prefix)
}
func (s *Store) GroupsKey(id, cid, service string) string {
	return "segments.groups.v5." + service + "." + s.signature + ".videoID." + id + "." + cid
}

// LastModified returns the content version used in the TypeScript ETag's timestamp field.
func (s *Store) LastModified(ctx context.Context, kind, id, service string) (int64, error) {
	if s == nil {
		return 0, ErrDisabled
	}
	var key string
	switch kind {
	case "skipSegments":
		key = SegmentsHashKey(hashVideo(id), service)
	case "skipSegmentsHash":
		key = SegmentsHashKey(id, service)
	case "videoLabel":
		key = s.LabelsKey(id, service)
	case "videoLabelHash":
		if len(id) == 4 {
			key = s.LabelsHashKey(id, service)
		} else {
			key = SegmentsHashKey(id, service)
		}
	default:
		return 0, errors.New("unknown ETag type")
	}
	// Validators must see the primary's current content even while invalidations are in flight.
	s.memory.record(false, false)
	data, err := s.primaryValue(ctx, key)
	if err != nil {
		return 0, err
	}
	sum := sha256.Sum256(data)
	return int64(binary.BigEndian.Uint64(sum[:8]) >> 16), nil
}

func (s *Store) ETag(ctx context.Context, kind, id, service string) (string, error) {
	v, err := s.LastModified(ctx, kind, id, service)
	if errors.Is(err, redis.Nil) {
		v = time.Now().UnixMilli()
	} else if err != nil {
		return "", err
	}
	return fmt.Sprintf(`"%s;%s;%s;%d;%s"`, kind, id, service, v, s.signature), nil
}

func Wrap(next http.Handler, config map[string]any) http.Handler {
	s, _ := New(config)
	return s.Wrap(next)
}

func (s *Store) Wrap(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s != nil {
			ctx := metrics.WithRedis(r.Context(), s.client)
			r = r.WithContext(context.WithValue(ctx, contextKey{}, s))
		}
		if tag := s.match(r); tag != "" {
			w.Header().Set("ETag", tag)
			w.WriteHeader(http.StatusNotModified)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Store) match(r *http.Request) string {
	tag := r.Header.Get("If-None-Match")
	if s == nil || s.client == nil || tag == "" || strings.HasPrefix(tag, "W/") {
		return ""
	}
	q := r.URL.Query()
	if q.Has("page") || q.Has("pageSize") || strings.HasPrefix(r.URL.Path, "/api/federation/") {
		return ""
	}
	switch strings.ToLower(strings.TrimSuffix(r.URL.Path, "/")) {
	case "/api/cidreplacement", "/api/contributionstats", "/api/communitystats":
		return ""
	}
	parts := strings.Split(strings.TrimSuffix(strings.TrimPrefix(tag, `"`), `"`), ";")
	if len(parts) != 5 || parts[1] == "" || parts[2] == "" || parts[4] != s.signature {
		return ""
	}
	stamp, err := strconv.ParseInt(parts[3], 10, 64)
	if err != nil {
		return ""
	}
	current, err := s.LastModified(r.Context(), parts[0], parts[1], parts[2])
	if err != nil || current != stamp {
		return ""
	}
	parts[3] = strconv.FormatInt(current, 10)
	return `"` + strings.Join(parts, ";") + `"`
}
