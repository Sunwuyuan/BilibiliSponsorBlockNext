package cid

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"sync"
	"time"

	"bsb/goapi/internal/cache"
	"github.com/google/uuid"
)

var cacheMu sync.Mutex
var cacheFilename = regexp.MustCompile(`^[0-9a-f]{64}\.json$`)
var temporaryFilename = regexp.MustCompile(`^[0-9a-f]{64}\.[0-9a-f-]{36}\.tmp$`)
var sweeps = map[string]*time.Timer{}

type diskCache struct {
	dir        string
	maxBytes   int64
	maxEntries int
}

func (c diskCache) set(key string, value any, ttl time.Duration) {
	expires := time.Now().Add(ttl)
	raw, err := json.Marshal(map[string]any{"expiresAt": expires.UnixMilli(), "value": value})
	if err != nil || len(raw) > 1<<20 || int64(len(raw)) > c.maxBytes || c.maxEntries < 1 {
		return
	}
	cacheMu.Lock()
	defer cacheMu.Unlock()
	if os.MkdirAll(c.dir, 0700) != nil {
		return
	}
	if _, err := c.prune(int64(len(raw)), 1); err != nil {
		return
	}
	hash := sha256.Sum256([]byte(key))
	base := filepath.Join(c.dir, hex.EncodeToString(hash[:]))
	tmp := base + "." + uuid.NewString() + ".tmp"
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return
	}
	defer os.Remove(tmp)
	_, err = f.Write(raw)
	cerr := f.Close()
	if err != nil || cerr != nil || os.Chtimes(tmp, expires, expires) != nil {
		return
	}
	if os.Rename(tmp, base+".json") == nil {
		c.scheduleSweep()
	}
}

// One timer per populated directory, including entries inherited on restart.
// Empty directories release their timer until another write populates them.
func (c diskCache) scheduleSweep() {
	if sweeps[c.dir] != nil {
		return
	}
	sweeps[c.dir] = time.AfterFunc(time.Hour, func() {
		cacheMu.Lock()
		defer cacheMu.Unlock()
		delete(sweeps, c.dir)
		if entries, err := c.prune(0, 0); err == nil && entries > 0 {
			c.scheduleSweep()
		}
	})
}
func (c diskCache) start() {
	cacheMu.Lock()
	defer cacheMu.Unlock()
	if entries, err := c.prune(0, 0); err == nil && entries > 0 {
		c.scheduleSweep()
	}
}
func (c diskCache) prune(reserveBytes int64, reserveEntries int) (int, error) {
	entries, err := os.ReadDir(c.dir)
	if err != nil {
		return 0, err
	}
	type record struct {
		path  string
		size  int64
		mtime time.Time
	}
	var live []record
	total := reserveBytes
	now := time.Now()
	for _, entry := range entries {
		if !cacheFilename.MatchString(entry.Name()) && !temporaryFilename.MatchString(entry.Name()) {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			return 0, err
		}
		p := filepath.Join(c.dir, entry.Name())
		if temporaryFilename.MatchString(entry.Name()) || !info.Mode().IsRegular() || info.Size() > 1<<20 || !info.ModTime().After(now) {
			if err = os.Remove(p); err != nil {
				return 0, err
			}
			continue
		}
		total += info.Size()
		live = append(live, record{p, info.Size(), info.ModTime()})
	}
	sort.Slice(live, func(i, j int) bool { return live[i].mtime.Before(live[j].mtime) })
	for i, r := range live {
		if total <= c.maxBytes && len(live)-i+reserveEntries <= c.maxEntries {
			return len(live) - i, nil
		}
		if err := os.Remove(r.path); err != nil {
			return 0, err
		}
		total -= r.size
	}
	return 0, nil
}

func snapshotHash(snapshot []candidate) string {
	type entry struct {
		UUID     string  `json:"UUID"`
		CID      string  `json:"cid"`
		Start    float64 `json:"startTime"`
		End      float64 `json:"endTime"`
		Category string  `json:"category"`
		Action   string  `json:"actionType"`
		Duration float64 `json:"videoDuration"`
		Time     int64   `json:"timeSubmitted"`
		Ported   int     `json:"ported"`
	}
	rows := make([]entry, len(snapshot))
	for i, s := range snapshot {
		rows[i] = entry{s.UUID, s.CID, s.StartTime, s.EndTime, s.Category, s.ActionType, s.VideoDuration, s.TimeSubmitted, s.Ported}
	}
	raw, err := json.Marshal(rows)
	if err != nil {
		return ""
	}
	return fmt.Sprintf("%x", sha256.Sum256(raw))
}

func invalidate(ctx context.Context, video, old, next string, segments []migratedSegment) error {
	store := cache.FromContext(ctx)
	if err := store.InvalidateSegments(ctx, cache.SegmentTarget{VideoID: video}); err != nil {
		return err
	}
	keys := []string{"cid.videoID." + video, "video.detail.v2.videoID." + video}
	for _, s := range segments {
		for _, id := range []string{old, next} {
			keys = append(keys, fmt.Sprintf("segments.v2.YouTube.videoID.%s.%s.shadow.%d", video, id, s.Submitted))
		}
	}
	return store.Invalidate(ctx, keys...)
}
